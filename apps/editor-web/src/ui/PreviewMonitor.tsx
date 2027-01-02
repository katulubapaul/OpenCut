import type { ProjectSnapshotV1 } from "@opencut/contracts";
import { PreviewEngine, type FrameStatsSnapshot } from "@opencut/preview-engine";
import { flaggedRanges, SAFE_ZONES } from "@opencut/timeline-core";
import { useEffect, useId, useRef, useState, type RefObject } from "react";

import {
  browserPreviewEnvironment,
  type PreviewEnvironment,
} from "../preview/preview-environment.js";
import { fontFilesUsed } from "../export/glyph-warnings.js";
import { BlurOutline } from "./BlurPanel.js";
import { ZoomOutline } from "./ZoomPanel.js";
import { AnnotationHandles } from "./AnnotatePanel.js";
import { KeyColorPicker } from "./GreenScreen.js";
import { OverlayHandles } from "./OverlayHandles.js";
import {
  activeVariant,
  withOverlayDraft,
  type PreviewQualityLevel,
} from "../store/editor-store.js";
import { CommandBar } from "./CommandBar.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { Icon } from "./icons.js";
import { useInspector } from "./Inspector.js";
import { assetDisplayName } from "./MediaBin.js";
import { formatTimecode } from "./timecode.js";

/** The store's playhead follows playback at most this often, to limit re-rendering. */
const PLAYHEAD_REPORT_INTERVAL_US = 100_000;
const STATS_REPORT_INTERVAL_US = 500_000;
const AVAILABILITY_REFRESH_INTERVAL_US = 5_000_000;

const QUALITY_LABELS: Readonly<Record<PreviewQualityLevel, string>> = {
  full: "Full",
  half: "Half",
  quarter: "Quarter",
};

let defaultEnvironment: PreviewEnvironment | null = null;
function environmentOrDefault(environment: PreviewEnvironment | undefined): PreviewEnvironment {
  if (environment !== undefined) return environment;
  defaultEnvironment ??= browserPreviewEnvironment();
  return defaultEnvironment;
}

export function PreviewMonitor({ environment }: { environment?: PreviewEnvironment | undefined }) {
  const { store } = useEditor();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const safeZoneHintId = useId();
  const [available, setAvailable] = useState(true);
  const [simplified, setSimplified] = useState(false);
  const snapshot = useEditorState((state) => state.project.snapshot);
  const playheadUs = useEditorState((state) => state.playheadUs);
  const preview = useEditorState((state) => state.preview);
  const qualityId = useId();
  const qualityHintId = useId();
  const safeZoneId = useId();
  const [showSafeZones, setShowSafeZones] = useState(true);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (canvas === null) return;
    const env = environmentOrDefault(environment);
    const context = env.getContext(canvas);
    if (context === null) {
      setAvailable(false);
      return;
    }
    const runtime = env.createRuntime({
      resolveMediaUrl: (assetId) => store.mediaUrl(assetId),
      assetKind: (assetId) => store.getState().project.snapshot?.assets[assetId]?.kind,
    });
    /** Last time the engine reported, so store updates it caused are not seeks. */
    let reportedUs = store.getState().playheadUs;
    let lastPlayheadReport = Number.NEGATIVE_INFINITY;
    let lastStatsReport = Number.NEGATIVE_INFINITY;
    let lastAvailabilityRefresh = Number.NEGATIVE_INFINITY;
    let disposed = false;

    const engine = new PreviewEngine({
      surface: canvas,
      context,
      clock: env.clock,
      decoder: runtime.decoder,
      live: runtime.live,
      requestFrame: (callback) => env.requestFrame(callback),
      cancelFrame: (handle) => env.cancelFrame(handle),
      quality: store.getState().preview.quality,
      ...(env.transitions === undefined ? {} : { transitions: env.transitions }),
      ...(env.colorFilter === undefined ? {} : { colorFilter: env.colorFilter }),
      ...(env.keyFilter === undefined ? {} : { keyFilter: env.keyFilter }),
      onTimeUpdate: (timeUs, playbackState) => {
        // The time of the frame on screen, for diagnostics and browser tests.
        canvas.dataset["timeUs"] = String(Math.round(timeUs));
        // When it was drawn, so a reader can tell how long ago that time was shown.
        canvas.dataset["drawnAtMs"] = String(performance.now());
        const animation = store.getState().animationPreview;
        if (animation !== null) {
          // An animation preview leaves the playhead alone and stops at the Clip's end.
          if (timeUs >= animation.endUs || playbackState === "ended") {
            store.stopAnimationPreview();
          }
          return;
        }
        const nowUs = env.clock.nowUs();
        if (
          playbackState === "playing" &&
          nowUs - lastPlayheadReport < PLAYHEAD_REPORT_INTERVAL_US
        ) {
          return;
        }
        lastPlayheadReport = nowUs;
        reportedUs = Math.round(timeUs);
        store.setPlayhead(reportedUs);
        if (playbackState === "ended") store.setPreviewStatus("ended");
      },
      onStats: (stats: FrameStatsSnapshot) => {
        const nowUs = env.clock.nowUs();
        if (nowUs - lastStatsReport < STATS_REPORT_INTERVAL_US) return;
        lastStatsReport = nowUs;
        store.reportPreviewStats({
          presentedFrames: stats.presented,
          droppedFrames: stats.dropped,
          suggestedQuality: stats.suggestedQuality,
        });
      },
      onDecodeError: () => {
        // A file may have been moved or deleted since the project loaded. Reloading
        // refreshes asset availability so the Timeline marks the affected clips.
        const nowUs = env.clock.nowUs();
        if (nowUs - lastAvailabilityRefresh < AVAILABILITY_REFRESH_INTERVAL_US) return;
        lastAvailabilityRefresh = nowUs;
        void store.resync("revision_gap");
      },
      onSimplified: setSimplified,
      unavailableLabel: (layer) => {
        const asset = store.getState().project.snapshot?.assets[layer.assetId];
        return asset === undefined
          ? "Media unavailable"
          : `${assetDisplayName(asset)} is ${asset.availability === "missing" ? "missing" : "unavailable"}`;
      },
    });

    // Only the fonts the Text Overlays use are fetched (all of them are 4.5 MB), when
    // they are first needed. Text drawn before its font arrived used a fallback font, so
    // it is drawn again.
    const requestedFonts = new Set<string>();
    const loadFontsFor = (next: ProjectSnapshotV1): void => {
      const variant = activeVariant(next);
      if (variant === undefined || env.loadFonts === undefined) return;
      const files = fontFilesUsed(variant).filter((file) => !requestedFonts.has(file));
      if (files.length === 0) return;
      for (const file of files) requestedFonts.add(file);
      void env.loadFonts(files).then(() => {
        if (!disposed) engine.invalidate();
      });
    };

    // A selected zoom is not drawn while paused, so its box can be placed on the whole frame.
    const selectedZooms = (state: ReturnType<typeof store.getState>): string[] => {
      const variant = activeVariant(state.project.snapshot);
      const ref = state.selection.clips.length === 1 ? state.selection.clips[0] : undefined;
      const clip = variant?.tracks
        .find((track) => track.id === ref?.trackId)
        ?.clips.find((item) => item.id === ref?.clipId);
      return clip?.generatedContent?.type === "zoom" ? [clip.id] : [];
    };
    engine.setZoomsHiddenWhilePaused(selectedZooms(store.getState()));
    // While a backdrop colour is picked, that clip shows its backdrop.
    const unkeyed = (state: ReturnType<typeof store.getState>) =>
      state.keyColorPick === null ? [] : [state.keyColorPick.clipId];
    engine.setKeyOffWhilePaused(unkeyed(store.getState()));

    let previous = store.getState();
    if (previous.project.snapshot !== null) {
      const drafted = withOverlayDraft(previous.project.snapshot, previous.overlayDraft);
      loadFontsFor(drafted);
      engine.setSnapshot(drafted);
    }
    engine.seek(previous.playheadUs);

    async function startPlayback(): Promise<void> {
      await env.prepareClock();
      if (disposed || store.getState().preview.status !== "playing") return;
      engine.play(store.getState().playheadUs);
    }

    const unsubscribe = store.subscribe(() => {
      const current = store.getState();
      const last = previous;
      previous = current;
      if (
        current.selection !== last.selection ||
        current.project.snapshot !== last.project.snapshot
      ) {
        engine.setZoomsHiddenWhilePaused(selectedZooms(current));
      }
      if (current.keyColorPick !== last.keyColorPick) engine.setKeyOffWhilePaused(unkeyed(current));
      const nextSnapshot = current.project.snapshot;
      if (
        nextSnapshot !== null &&
        (nextSnapshot !== last.project.snapshot || current.overlayDraft !== last.overlayDraft)
      ) {
        // An overlay being dragged shows at its new place before the edit is made.
        const drafted = withOverlayDraft(nextSnapshot, current.overlayDraft);
        loadFontsFor(drafted);
        engine.setSnapshot(drafted);
      } else if (current.previewEpoch !== last.previewEpoch) {
        engine.invalidate();
      }
      if (current.animationPreview !== last.animationPreview) {
        if (current.animationPreview !== null) {
          engine.play(current.animationPreview.startUs);
        } else if (current.preview.status !== "playing") {
          // Back to the playhead first, so the pause draws (and reports) the playhead's
          // frame rather than where the animation stopped.
          reportedUs = current.playheadUs;
          engine.seek(current.playheadUs);
          engine.pause();
        }
      }
      if (current.preview.quality !== last.preview.quality)
        engine.setQuality(current.preview.quality);
      if (current.playheadUs !== last.playheadUs && current.playheadUs !== reportedUs) {
        reportedUs = current.playheadUs;
        engine.seek(current.playheadUs);
      }
      if (current.preview.status !== last.preview.status) {
        if (current.preview.status === "playing") void startPlayback();
        else if (engine.state === "playing") engine.pause();
      }
    });

    return () => {
      disposed = true;
      unsubscribe();
      engine.dispose();
      runtime.dispose();
      if (store.getState().preview.status === "playing") store.setPreviewStatus("paused");
    };
  }, [store, environment]);

  if (snapshot === null) return null;
  const variant = activeVariant(snapshot);
  const aspectRatio = variant?.aspectRatio ?? "16:9";
  const durationUs = variant?.durationUs ?? 0;
  const suggestion = preview.suggestedQuality;
  const zone = SAFE_ZONES[variant?.safeZonePreset ?? "youtube"];
  const flaggedNow =
    variant === undefined
      ? []
      : flaggedRanges(variant).filter(
          (range) => playheadUs >= range.startUs && playheadUs < range.endUs,
        );
  const percent = (value: number) => `${String(Math.round(value * 10_000) / 100)}%`;

  return (
    <section aria-labelledby="preview-heading" className="preview" data-aspect-ratio={aspectRatio}>
      <h3 id="preview-heading">Preview</h3>
      {available ? (
        <div className="preview-stage" ref={stageRef}>
          <canvas
            ref={canvasRef}
            className="preview-canvas"
            role="img"
            aria-label={`Preview of ${snapshot.name} at ${formatTimecode(playheadUs)}`}
          />
          {showSafeZones ? (
            <div
              className="safe-zone"
              data-testid="safe-zone"
              data-preset={zone.preset}
              aria-hidden="true"
            >
              <div
                className="safe-zone-area"
                style={{
                  left: percent(zone.safe.left),
                  top: percent(zone.safe.top),
                  width: percent(zone.safe.right - zone.safe.left),
                  height: percent(zone.safe.bottom - zone.safe.top),
                }}
              />
              {zone.overlays.map((overlay) => (
                <div
                  key={overlay.label}
                  className="safe-zone-covered"
                  style={{
                    left: percent(overlay.left),
                    top: percent(overlay.top),
                    width: percent(overlay.right - overlay.left),
                    height: percent(overlay.bottom - overlay.top),
                  }}
                >
                  <span>{overlay.label}</span>
                </div>
              ))}
            </div>
          ) : null}
          <BlurOutline />
          <ZoomOutline />
          <AnnotationHandles />
          <OverlayHandles />
          <KeyColorPicker canvas={canvasRef} />
        </div>
      ) : (
        <p role="alert">
          Preview is not available in this browser because it cannot draw to a canvas.
        </p>
      )}
      <div className="preview-bar">
        <p data-testid="preview-position" className="preview-position">
          <span className="visually-hidden">{aspectRatio} canvas, playhead </span>
          {formatTimecode(playheadUs)}
          <span className="preview-duration"> of {formatTimecode(durationUs)}</span>
          <span className="visually-hidden">
            {preview.status === "playing"
              ? ", playing"
              : preview.status === "ended"
                ? ", ended"
                : ""}
          </span>
        </p>
        <CommandBar label="Playback" groups={["playback"]} display="icons" className="transport" />
        <div className="preview-tools">
          <span className="preview-option">
            <input
              id={safeZoneId}
              type="checkbox"
              checked={showSafeZones}
              aria-label={`Show ${zone.name}`}
              aria-describedby={safeZoneHintId}
              onChange={(event) => setShowSafeZones(event.target.checked)}
            />
            <label htmlFor={safeZoneId} title={`Show ${zone.name}`}>
              Safe zone
            </label>
            <span
              id={safeZoneHintId}
              className="visually-hidden"
              data-testid="safe-zone-description"
            >
              {showSafeZones
                ? zone.overlays.length === 0
                  ? `${zone.name}: some screens cut off the edges. Keep important content inside the dashed box.`
                  : `Shaded areas are covered by ${zone.preset === "tiktok" ? "TikTok" : "YouTube"}: ${zone.overlays.map((overlay) => overlay.label.toLowerCase()).join("; ")}. Keep important content inside the dashed box.`
                : ""}
            </span>
          </span>
          <span className="preview-quality">
            <label htmlFor={qualityId} className="visually-hidden">
              Preview quality
            </label>
            <select
              id={qualityId}
              value={preview.quality}
              title="Preview quality. Changes only the Preview, not the export."
              aria-describedby={qualityHintId}
              onChange={(event) =>
                store.setPreviewQuality(event.target.value as PreviewQualityLevel)
              }
            >
              {(Object.keys(QUALITY_LABELS) as PreviewQualityLevel[]).map((quality) => (
                <option key={quality} value={quality}>
                  {QUALITY_LABELS[quality]}
                </option>
              ))}
            </select>
            <span id={qualityHintId} className="visually-hidden">
              Changes only the Preview. Export settings are not affected.
            </span>
          </span>
          <PreviewViewButtons stageRef={stageRef} />
        </div>
      </div>
      <p role="status" aria-live="polite" data-testid="reframe-flag">
        {flaggedNow.length === 0
          ? ""
          : `Needs adjustment here: ${flaggedNow
              .map(
                (range) =>
                  `${range.reason === "subject_lost" ? "the subject was lost" : "the subject leaves the safe zone"} (${formatTimecode(range.startUs)} to ${formatTimecode(range.endUs)})`,
              )
              .join("; ")}.`}
      </p>
      <p role="status" aria-live="polite" data-testid="preview-performance">
        {suggestion === null
          ? preview.droppedFrames > 0
            ? `Dropped ${String(preview.droppedFrames)} of ${String(preview.presentedFrames)} frames.`
            : ""
          : `Playback is dropping frames (${String(preview.droppedFrames)} of ${String(preview.presentedFrames)}).`}
      </p>
      <p role="status" aria-live="polite" data-testid="preview-simplified">
        {simplified
          ? "Simplified Preview: this transition is shown as a dissolve. The export is not affected."
          : ""}
      </p>
      {suggestion === null ? null : (
        <button type="button" onClick={() => store.setPreviewQuality(suggestion)}>
          Switch Preview to {QUALITY_LABELS[suggestion].toLowerCase()} quality
        </button>
      )}
    </section>
  );
}

/** Buttons that give the picture more room: focus mode (hides side panels) and full screen. */
function PreviewViewButtons({ stageRef }: { stageRef: RefObject<HTMLDivElement | null> }) {
  const layout = useInspector();
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    const update = () => setFullscreen(document.fullscreenElement === stageRef.current);
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, [stageRef]);
  const canFullscreen = typeof document !== "undefined" && document.fullscreenEnabled === true;
  return (
    <>
      {layout === null ? null : (
        <button
          type="button"
          className="icon-button"
          aria-pressed={layout.focusPreview}
          title={
            layout.focusPreview ? "Show side panels" : "Focus on the preview (hide side panels)"
          }
          onClick={() => layout.setFocusPreview(!layout.focusPreview)}
        >
          <Icon name={layout.focusPreview ? "collapse" : "expand"} />
          <span className="visually-hidden">Focus on the preview</span>
        </button>
      )}
      {canFullscreen ? (
        <button
          type="button"
          className="icon-button"
          title={fullscreen ? "Exit full screen (Esc)" : "Full screen"}
          onClick={() => {
            if (document.fullscreenElement !== null) void document.exitFullscreen();
            else void stageRef.current?.requestFullscreen();
          }}
        >
          <Icon name="fullscreen" />
          <span className="visually-hidden">{fullscreen ? "Exit full screen" : "Full screen"}</span>
        </button>
      ) : null}
    </>
  );
}
