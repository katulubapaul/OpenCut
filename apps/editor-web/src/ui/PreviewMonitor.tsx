import { PreviewEngine, type FrameStatsSnapshot } from "@opencut/preview-engine";
import { useEffect, useId, useRef, useState } from "react";

import {
  browserPreviewEnvironment,
  type PreviewEnvironment,
} from "../preview/preview-environment.js";
import { activeVariant, type PreviewQualityLevel } from "../store/editor-store.js";
import { CommandBar } from "./CommandBar.js";
import { useEditor, useEditorState } from "./editor-context.js";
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
  const [available, setAvailable] = useState(true);
  const snapshot = useEditorState((state) => state.project.snapshot);
  const playheadUs = useEditorState((state) => state.playheadUs);
  const preview = useEditorState((state) => state.preview);
  const qualityId = useId();
  const qualityHintId = useId();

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
      onTimeUpdate: (timeUs, playbackState) => {
        // The time of the frame on screen, for diagnostics and browser tests.
        canvas.dataset["timeUs"] = String(Math.round(timeUs));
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
      unavailableLabel: (layer) => {
        const asset = store.getState().project.snapshot?.assets[layer.assetId];
        return asset === undefined
          ? "Media unavailable"
          : `${assetDisplayName(asset)} is ${asset.availability === "missing" ? "missing" : "unavailable"}`;
      },
    });

    let previous = store.getState();
    if (previous.project.snapshot !== null) engine.setSnapshot(previous.project.snapshot);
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
      const nextSnapshot = current.project.snapshot;
      if (nextSnapshot !== null && nextSnapshot !== last.project.snapshot) {
        engine.setSnapshot(nextSnapshot);
      } else if (current.previewEpoch !== last.previewEpoch) {
        engine.invalidate();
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

  return (
    <section aria-labelledby="preview-heading" className="preview" data-aspect-ratio={aspectRatio}>
      <h3 id="preview-heading">Preview</h3>
      {available ? (
        <canvas
          ref={canvasRef}
          className="preview-canvas"
          role="img"
          aria-label={`Preview of ${snapshot.name} at ${formatTimecode(playheadUs)}`}
        />
      ) : (
        <p role="alert">
          Preview is not available in this browser because it cannot draw to a canvas.
        </p>
      )}
      <p data-testid="preview-position">
        {aspectRatio} canvas, playhead {formatTimecode(playheadUs)} of {formatTimecode(durationUs)}
        {preview.status === "playing" ? ", playing" : preview.status === "ended" ? ", ended" : ""}
      </p>
      <CommandBar label="Playback" groups={["playback"]} />
      <div className="preview-quality">
        <label htmlFor={qualityId}>Preview quality</label>{" "}
        <select
          id={qualityId}
          value={preview.quality}
          aria-describedby={qualityHintId}
          onChange={(event) => store.setPreviewQuality(event.target.value as PreviewQualityLevel)}
        >
          {(Object.keys(QUALITY_LABELS) as PreviewQualityLevel[]).map((quality) => (
            <option key={quality} value={quality}>
              {QUALITY_LABELS[quality]}
            </option>
          ))}
        </select>{" "}
        <span id={qualityHintId} className="hint">
          Changes only the Preview. Export settings are not affected.
        </span>
      </div>
      <p role="status" aria-live="polite" data-testid="preview-performance">
        {suggestion === null
          ? preview.droppedFrames > 0
            ? `Dropped ${String(preview.droppedFrames)} of ${String(preview.presentedFrames)} frames.`
            : ""
          : `Playback is dropping frames (${String(preview.droppedFrames)} of ${String(preview.presentedFrames)}).`}
      </p>
      {suggestion === null ? null : (
        <button type="button" onClick={() => store.setPreviewQuality(suggestion)}>
          Switch Preview to {QUALITY_LABELS[suggestion].toLowerCase()} quality
        </button>
      )}
    </section>
  );
}
