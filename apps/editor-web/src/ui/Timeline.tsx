import {
  clipSpeed as clipSpeedOf,
  CODE_LANGUAGE_NAMES,
  type AnnotationShape,
  type ClipV1,
  type ProjectSnapshotV1,
  type TrackV1,
  type TransitionV1,
} from "@opencut/contracts";
import { EMPHASIS_NAMES, ENTRANCE_NAMES } from "@opencut/motion";
import { transitionWindows } from "@opencut/preview-engine";
import { flaggedRanges, markersOf, maxTransitionUs } from "@opencut/timeline-core";
import { fitDuration } from "@opencut/transitions";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import type { ClipRef } from "../store/editor-store.js";
import {
  activeVariantOf,
  buildMove,
  buildTrim,
  clipEndUs,
  type EditBuildResult,
} from "../timeline/timeline-edits.js";
import {
  orderedTracks,
  pxPerSecondAt,
  pxToUs,
  snapInterval,
  snapPoints,
  snapTime,
  SNAP_THRESHOLD_PX,
  timelineWidthPx,
  US_PER_SECOND,
  usToPx,
} from "../timeline/timeline-geometry.js";
import {
  acceptsTransitions,
  cutNear,
  describeTransition,
  durationFromEdge,
  placeFor,
  placeKey,
  rememberKind,
  samePlace,
  transitionFor,
  TRANSITION_DRAG_TYPE,
  type TransitionPlaceRef,
} from "../transitions/transition-places.js";
import { describeClipAudio, describeClipSpeed } from "../timeline/clip-audio.js";
import { ClipFilmstrip, ClipWaveform } from "./ClipVisuals.js";
import { CommandBar } from "./CommandBar.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { Icon } from "./icons.js";
import { useInspector } from "./Inspector.js";
import { assetDisplayName } from "./MediaBin.js";
import { formatTimecode, spokenTime } from "./timecode.js";

/** Pointer movement below this many pixels is a click, not a drag. */
const DRAG_START_PX = 3;
/** A Transition dropped this close to a Cut lands on it. */
const CUT_DROP_PX = 24;

interface EdgeDrag {
  readonly trackId: string;
  readonly transition: TransitionV1;
  readonly edge: "start" | "end";
  readonly pointerId: number;
  /** Duration if released now. */
  readonly durationUs: number;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

type DragMode = "move" | "trim-start" | "trim-end";

interface DragState {
  readonly mode: DragMode;
  readonly ref: ClipRef;
  readonly pointerId: number;
  readonly originX: number;
  readonly originY: number;
  readonly clip: ClipV1;
  readonly active: boolean;
  /** Where the Clip would land if released now. */
  readonly preview: {
    readonly trackId: string;
    readonly startUs: number;
    readonly durationUs: number;
  };
  readonly snappedTo: number | null;
}

const KIND_LABELS: Readonly<Record<TrackV1["kind"], string>> = {
  video: "Video",
  audio: "Audio",
  caption: "Captions",
  graphic: "Graphics",
};

/** "Video 1", "Audio 1", "Video 2", ... numbered per kind in Track order. */
export function trackLabels(tracks: readonly TrackV1[]): Map<string, string> {
  const counts = new Map<string, number>();
  const labels = new Map<string, string>();
  for (const track of tracks) {
    const count = (counts.get(track.kind) ?? 0) + 1;
    counts.set(track.kind, count);
    labels.set(track.id, `${KIND_LABELS[track.kind]} ${String(count)}`);
  }
  return labels;
}

export interface UnavailableClip {
  readonly trackId: string;
  readonly clipId: string;
  readonly assetName: string;
  readonly reason: "missing" | "unsupported" | "unknown";
}

/** Clips whose Source Asset cannot be played, in Track and time order. */
export function unavailableClips(snapshot: ProjectSnapshotV1): UnavailableClip[] {
  const variant = activeVariantOf(snapshot);
  if (variant === undefined) return [];
  return orderedTracks(variant).flatMap((track) =>
    [...track.clips]
      .sort((a, b) => a.timelineStartUs - b.timelineStartUs)
      .flatMap((clip): UnavailableClip[] => {
        if (clip.assetId === null) return [];
        const asset = snapshot.assets[clip.assetId];
        if (asset?.availability === "available") return [];
        return [
          {
            trackId: track.id,
            clipId: clip.id,
            assetName: asset === undefined ? clip.assetId : assetDisplayName(asset),
            reason:
              asset === undefined
                ? "unknown"
                : asset.availability === "missing"
                  ? "missing"
                  : "unsupported",
          },
        ];
      }),
  );
}

export const CARD_NAMES = { pause: "Pause and try", quiz: "Quiz", list: "List card" } as const;

export const ANNOTATION_NAMES: Readonly<Record<AnnotationShape, string>> = {
  arrow: "Arrow",
  box: "Box",
  circle: "Circle",
  highlight: "Highlight",
  spotlight: "Spotlight",
  step: "Step",
  keys: "Keys",
  click: "Click",
  code: "Code",
  card: "Card",
};

const UNAVAILABLE_TEXT: Readonly<Record<UnavailableClip["reason"], string>> = {
  missing: "media missing",
  unsupported: "media unsupported",
  unknown: "media not in project",
};

export function clipName(snapshot: ProjectSnapshotV1, clip: ClipV1): string {
  if (clip.assetId !== null) {
    const asset = snapshot.assets[clip.assetId];
    return asset === undefined ? "Missing asset" : assetDisplayName(asset);
  }
  switch (clip.generatedContent?.type) {
    case "caption":
    case "text":
      return clip.generatedContent.text.length > 0 ? clip.generatedContent.text : "Empty text";
    case "chapter_marker":
      return `Chapter: ${clip.generatedContent.title}`;
    case "emphasis":
      return `Emphasis: ${clip.generatedContent.label}`;
    case "blur":
      return clip.generatedContent.shape === "ellipse" ? "Blur (oval)" : "Blur";
    case "zoom":
      return `Zoom ${String(Math.round(clip.generatedContent.scale * 100))}%`;
    case "annotation":
      return clip.generatedContent.shape === "step"
        ? `Step ${clip.generatedContent.label}`
        : clip.generatedContent.shape === "keys"
          ? `Keys: ${clip.generatedContent.label}`
          : clip.generatedContent.card !== undefined
            ? CARD_NAMES[clip.generatedContent.card.kind]
            : clip.generatedContent.code !== undefined
              ? `Code (${CODE_LANGUAGE_NAMES[clip.generatedContent.code.language]})`
              : ANNOTATION_NAMES[clip.generatedContent.shape];
    case undefined:
      return "Clip";
  }
}

/** ", in: Fade, out: Slide up, emphasis: Pulse, 3 keyframes" for assistive technology. */
export function describeAnimation(clip: ClipV1): string {
  const animation = clip.animation;
  if (animation == null) return "";
  const parts = [
    animation.in === null ? null : `in: ${ENTRANCE_NAMES[animation.in.preset]}`,
    animation.out === null ? null : `out: ${ENTRANCE_NAMES[animation.out.preset]}`,
    animation.emphasis === null ? null : `emphasis: ${EMPHASIS_NAMES[animation.emphasis.preset]}`,
    animation.keyframes.length === 0
      ? null
      : `${String(animation.keyframes.length)} keyframe${animation.keyframes.length === 1 ? "" : "s"}`,
  ].filter((part) => part !== null);
  return parts.length === 0 ? "" : `, ${parts.join(", ")}`;
}

function isSelected(selection: readonly ClipRef[], ref: ClipRef): boolean {
  return selection.some((item) => item.trackId === ref.trackId && item.clipId === ref.clipId);
}

/** Ruler tick spacing so labels stay at least ~80 px apart. */
function tickStepUs(pxPerSecond: number): number {
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300];
  const seconds = steps.find((step) => step * pxPerSecond >= 80) ?? 600;
  return seconds * US_PER_SECOND;
}

function Ruler({
  widthPx,
  pxPerSecond,
  durationUs,
  playheadUs,
  onScrub,
}: {
  widthPx: number;
  pxPerSecond: number;
  durationUs: number;
  playheadUs: number;
  onScrub: (timeUs: number) => void;
}) {
  const stepUs = tickStepUs(pxPerSecond);
  const totalUs = pxToUs(widthPx, pxPerSecond);
  const ticks: number[] = [];
  for (let at = 0; at <= totalUs; at += stepUs) ticks.push(at);

  function scrubFrom(event: ReactPointerEvent<HTMLDivElement>): void {
    const rect = event.currentTarget.getBoundingClientRect();
    onScrub(pxToUs(event.clientX - rect.left, pxPerSecond));
  }

  return (
    <div
      className="timeline-ruler"
      role="slider"
      tabIndex={0}
      aria-label="Playhead"
      aria-valuemin={0}
      aria-valuemax={durationUs}
      aria-valuenow={playheadUs}
      aria-valuetext={`${spokenTime(playheadUs)} of ${spokenTime(durationUs)}`}
      style={{ width: widthPx }}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture?.(event.pointerId);
        scrubFrom(event);
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture?.(event.pointerId) === true) scrubFrom(event);
      }}
    >
      {ticks.map((at) => (
        <span
          key={at}
          className="timeline-tick"
          aria-hidden="true"
          style={{ left: usToPx(at, pxPerSecond) }}
        >
          {formatTimecode(at)}
        </span>
      ))}
    </div>
  );
}

const TRACK_ICONS: Readonly<Record<TrackV1["kind"], string>> = {
  video: "film",
  audio: "audio",
  caption: "captions",
  graphic: "layers",
};

export function Timeline() {
  const { store } = useEditor();
  const snapshot = useEditorState((state) => state.project.snapshot);
  const selection = useEditorState((state) => state.selection.clips);
  const playheadUs = useEditorState((state) => state.playheadUs);
  const view = useEditorState((state) => state.timelineView);
  const proposal = useEditorState((state) => state.transcription.proposal);
  const [drag, setDragState] = useState<DragState | null>(null);
  // Pointer handlers read the ref so a second event in one frame sees the latest drag.
  const dragRef = useRef<DragState | null>(null);
  const setDrag = (next: DragState | null) => {
    dragRef.current = next;
    setDragState(next);
  };
  const suppressClick = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const pxPerSecond = pxPerSecondAt(view.zoomIndex);
  const inspector = useInspector();
  const transitionTarget = useEditorState((state) => state.transitionTarget);
  const [dropTarget, setDropTarget] = useState<TransitionPlaceRef | null>(null);
  const [edgeDrag, setEdgeDragState] = useState<EdgeDrag | null>(null);
  const edgeRef = useRef<EdgeDrag | null>(null);
  const setEdgeDrag = (next: EdgeDrag | null) => {
    edgeRef.current = next;
    setEdgeDragState(next);
  };

  // Ctrl (or ⌘) with the wheel, or a trackpad pinch, zooms as in other editors. The
  // listener is not passive, so it can stop the browser from zooming the page instead.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (scroller === null) return;
    const onWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      const zoom = store.getState().timelineView.zoomIndex;
      store.setZoom(zoom + (event.deltaY < 0 ? 1 : -1));
    };
    scroller.addEventListener("wheel", onWheel, { passive: false });
    return () => scroller.removeEventListener("wheel", onWheel);
  }, [store]);

  // Keep the playhead in view when the zoom level changes.
  useEffect(() => {
    const scroller = scrollRef.current;
    if (scroller === null) return;
    const x = usToPx(store.getState().playheadUs, pxPerSecond);
    if (x < scroller.scrollLeft || x > scroller.scrollLeft + scroller.clientWidth) {
      scroller.scrollLeft = Math.max(0, x - scroller.clientWidth / 2);
    }
  }, [pxPerSecond, store]);

  const variant = snapshot === null ? undefined : activeVariantOf(snapshot);
  if (snapshot === null || variant === undefined) return null;
  const tracks = orderedTracks(variant);
  const labels = trackLabels(tracks);
  const widthPx = timelineWidthPx(variant.durationUs, pxPerSecond);
  const hasClips = tracks.some((track) => track.clips.length > 0);
  const unavailable = unavailableClips(snapshot);
  const unavailableById = new Map(
    unavailable.map((item) => [`${item.trackId}\u0000${item.clipId}`, item]),
  );

  function trackAt(clientY: number, fallback: string): string {
    for (const [trackId, row] of rowRefs.current) {
      const rect = row.getBoundingClientRect();
      if (rect.height > 0 && clientY >= rect.top && clientY < rect.bottom) return trackId;
    }
    return fallback;
  }

  /** Where a drag would put the Clip, with snapping applied. */
  function previewFor(
    current: DragState,
    clientX: number,
    clientY: number,
  ): Pick<DragState, "preview" | "snappedTo"> {
    const { clip, mode } = current;
    const deltaUs = pxToUs(clientX - current.originX, pxPerSecond);
    const points =
      view.snapping && variant !== undefined
        ? snapPoints(variant, store.getState().playheadUs, new Set([clip.id]))
        : [];
    const thresholdUs = pxToUs(SNAP_THRESHOLD_PX, pxPerSecond);
    if (mode === "move") {
      const snapped = snapInterval(
        Math.max(0, clip.timelineStartUs + deltaUs),
        clip.timelineDurationUs,
        points,
        thresholdUs,
      );
      return {
        preview: {
          trackId: trackAt(clientY, current.ref.trackId),
          startUs: Math.max(0, snapped.timeUs),
          durationUs: clip.timelineDurationUs,
        },
        snappedTo: snapped.snappedTo,
      };
    }
    const edgeUs = mode === "trim-start" ? clip.timelineStartUs : clipEndUs(clip);
    const snapped = snapTime(edgeUs + deltaUs, points, thresholdUs);
    const latest = store.getState().project.snapshot;
    const result =
      latest === null
        ? null
        : buildTrim(latest, current.ref, mode === "trim-start" ? "start" : "end", snapped.timeUs);
    if (result?.ok === true && result.command.type === "trim_clip") {
      return {
        preview: {
          trackId: current.ref.trackId,
          startUs: result.command.timelineStartUs,
          durationUs: result.command.timelineDurationUs,
        },
        snappedTo: snapped.snappedTo,
      };
    }
    return {
      preview: {
        trackId: current.ref.trackId,
        startUs: clip.timelineStartUs,
        durationUs: clip.timelineDurationUs,
      },
      snappedTo: null,
    };
  }

  function beginDrag(
    event: ReactPointerEvent<HTMLElement>,
    mode: DragMode,
    ref: ClipRef,
    clip: ClipV1,
  ): void {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setDrag({
      mode,
      ref,
      clip,
      pointerId: event.pointerId,
      originX: event.clientX,
      originY: event.clientY,
      active: false,
      preview: {
        trackId: ref.trackId,
        startUs: clip.timelineStartUs,
        durationUs: clip.timelineDurationUs,
      },
      snappedTo: null,
    });
  }

  function moveDrag(event: ReactPointerEvent<HTMLElement>): void {
    const drag = dragRef.current;
    if (drag === null || event.pointerId !== drag.pointerId) return;
    const distance = Math.hypot(event.clientX - drag.originX, event.clientY - drag.originY);
    if (!drag.active && distance < DRAG_START_PX) return;
    setDrag({ ...drag, active: true, ...previewFor(drag, event.clientX, event.clientY) });
  }

  async function endDrag(event: ReactPointerEvent<HTMLElement>): Promise<void> {
    const finished = dragRef.current;
    if (finished === null || event.pointerId !== finished.pointerId) return;
    setDrag(null);
    if (!finished.active) return;
    suppressClick.current = true;
    const latest = store.getState().project.snapshot;
    if (latest === null) return;
    const { preview, ref, mode } = finished;
    let result: EditBuildResult;
    if (mode === "move") {
      result = buildMove(latest, ref, preview.trackId, preview.startUs);
    } else if (mode === "trim-start") {
      result = buildTrim(latest, ref, "start", preview.startUs);
    } else {
      result = buildTrim(latest, ref, "end", preview.startUs + preview.durationUs);
    }
    if (!result.ok) return;
    if ((await store.dispatchCommand(result.command)) && mode === "move") {
      store.setSelection([{ trackId: preview.trackId, clipId: ref.clipId }]);
    }
  }

  function onClipClick(
    event: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean },
    ref: ClipRef,
  ) {
    if (suppressClick.current) {
      suppressClick.current = false;
      return;
    }
    const current = store.getState().selection.clips;
    if (event.shiftKey || event.metaKey || event.ctrlKey) {
      store.setSelection(
        isSelected(current, ref)
          ? current.filter((item) => item.trackId !== ref.trackId || item.clipId !== ref.clipId)
          : [...current, ref],
      );
    } else {
      store.setSelection(isSelected(current, ref) && current.length === 1 ? [] : [ref]);
    }
  }

  function onClipKeyDown(event: ReactKeyboardEvent<HTMLButtonElement>): void {
    if (event.key === "Escape") store.setSelection([]);
  }

  const nameOf = (clipId: string) => {
    const clip = variant.tracks.flatMap((item) => item.clips).find((item) => item.id === clipId);
    return clip === undefined ? "a clip" : clipName(snapshot, clip);
  };

  /** The Timeline time under a pointer on a Track row. */
  function timeOnRow(trackId: string, clientX: number): number {
    const row = rowRefs.current.get(trackId);
    const left = row?.getBoundingClientRect().left ?? 0;
    return Math.max(0, pxToUs(clientX - left, pxPerSecond));
  }

  function openTransition(ref: TransitionPlaceRef): void {
    store.setTransitionTarget(ref);
    inspector?.show("transitions");
  }

  /** Sets a Transition, with its duration limited to what the Clips allow. */
  function saveTransition(trackId: string, transition: TransitionV1): void {
    const track = variant?.tracks.find((item) => item.id === trackId);
    if (track === undefined || variant === undefined || snapshot === null) return;
    const max = maxTransitionUs(track, transition, snapshot.assets) ?? 0;
    void store.dispatchCommand({
      type: "set_transition",
      variantId: variant.id,
      trackId,
      transition: { ...transition, durationUs: fitDuration(transition.durationUs, max).durationUs },
    });
  }

  function dropKind(track: TrackV1, clientX: number, kind: string): void {
    setDropTarget(null);
    if (snapshot === null || variant === undefined) return;
    const ref = cutNear(track, timeOnRow(track.id, clientX), pxToUs(CUT_DROP_PX, pxPerSecond));
    const place = ref === null ? null : placeFor(snapshot, variant, ref, nameOf);
    if (place === null || place.maxUs <= 0) return;
    rememberKind(storage(), kind);
    saveTransition(
      track.id,
      transitionFor(place, kind, () => store.newId()),
    );
    openTransition(place);
  }

  const playheadX = usToPx(playheadUs, pxPerSecond);
  const snapX =
    drag?.active === true && drag.snappedTo !== null ? usToPx(drag.snappedTo, pxPerSecond) : null;

  return (
    <section aria-labelledby="timeline-heading" className="timeline">
      <div className="timeline-header">
        <h3 id="timeline-heading">Timeline</h3>
        <CommandBar label="Timeline" groups={["timeline"]} display="icons" />
        <CommandBar
          label="Timeline view"
          groups={["view"]}
          display="icons"
          className="timeline-view-tools"
        />
      </div>
      <p className="hint timeline-summary" data-testid="timeline-summary">
        Zoom {pxPerSecond} pixels per second. Snapping {view.snapping ? "on" : "off"}.{" "}
        {hasClips
          ? `${String(selection.length)} selected.`
          : "The timeline is empty. Add media from the media bin to start editing."}
      </p>
      {unavailable.length === 0 ? null : (
        <div role="alert" className="timeline-unavailable" data-testid="unavailable-media">
          <p>
            {unavailable.length === 1
              ? "1 clip uses media that cannot be played. The rest of the project still plays."
              : `${String(unavailable.length)} clips use media that cannot be played. The rest of the project still plays.`}
          </p>
          <ul aria-label="Clips with unavailable media">
            {unavailable.map((item) => {
              const located = variant.tracks
                .find((candidate) => candidate.id === item.trackId)
                ?.clips.find((candidate) => candidate.id === item.clipId);
              return (
                <li key={`${item.trackId}-${item.clipId}`}>
                  <button
                    type="button"
                    onClick={() => {
                      store.setSelection([{ trackId: item.trackId, clipId: item.clipId }]);
                      if (located !== undefined) store.setPlayhead(located.timelineStartUs);
                    }}
                  >
                    {item.assetName} on {labels.get(item.trackId) ?? item.trackId} at{" "}
                    {formatTimecode(located?.timelineStartUs ?? 0)}: {UNAVAILABLE_TEXT[item.reason]}
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
      )}
      <div className="timeline-scroll" ref={scrollRef} style={{ overflowX: "auto" }}>
        <div className="timeline-content" style={{ position: "relative", width: widthPx }}>
          <Ruler
            widthPx={widthPx}
            pxPerSecond={pxPerSecond}
            durationUs={variant.durationUs}
            playheadUs={playheadUs}
            onScrub={(timeUs) => store.setPlayhead(timeUs)}
          />
          {markersOf(variant).map((marker) => (
            <button
              key={marker.id}
              type="button"
              className="timeline-marker"
              data-color={marker.color}
              data-marker-id={marker.id}
              aria-label={`Marker${marker.label === "" ? "" : ` ${marker.label}`}, ${spokenTime(marker.atUs)}. Go to marker`}
              title={`${marker.label === "" ? "Marker" : marker.label} (${formatTimecode(marker.atUs)})`}
              style={{ left: usToPx(marker.atUs, pxPerSecond) }}
              onClick={() => store.setPlayhead(marker.atUs)}
            />
          ))}
          {flaggedRanges(variant).map((range) => (
            <button
              key={`${range.clipId}-${String(range.startUs)}`}
              type="button"
              className="timeline-flag"
              data-reason={range.reason}
              style={{
                left: usToPx(range.startUs, pxPerSecond),
                width: Math.max(4, usToPx(range.endUs - range.startUs, pxPerSecond)),
              }}
              aria-label={`Needs adjustment, ${spokenTime(range.startUs)} to ${spokenTime(range.endUs)}: ${range.reason === "subject_lost" ? "subject lost" : "subject outside the safe zone"}`}
              title={
                range.reason === "subject_lost" ? "Subject lost" : "Subject outside the safe zone"
              }
              onClick={() => store.setPlayhead(range.startUs)}
            />
          ))}
          {tracks.map((track) => {
            const label = labels.get(track.id) ?? track.id;
            const ghost = drag?.active === true && drag.preview.trackId === track.id ? drag : null;
            return (
              <div
                key={track.id}
                role="group"
                aria-label={`${label} track${variant.ducking?.musicTrackIds.includes(track.id) === true ? ", music lowered under speech" : ""}`}
                className="timeline-track"
                data-track-id={track.id}
                data-track-kind={track.kind}
                style={{ position: "relative" }}
                ref={(element) => {
                  if (element === null) rowRefs.current.delete(track.id);
                  else rowRefs.current.set(track.id, element);
                }}
                onDragOver={(event) => {
                  if (!event.dataTransfer.types.includes(TRANSITION_DRAG_TYPE)) return;
                  const ref = acceptsTransitions(track)
                    ? cutNear(
                        track,
                        timeOnRow(track.id, event.clientX),
                        pxToUs(CUT_DROP_PX, pxPerSecond),
                      )
                    : null;
                  if (ref === null) {
                    if (dropTarget?.trackId === track.id) setDropTarget(null);
                    return;
                  }
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "copy";
                  if (!samePlace(dropTarget, ref)) setDropTarget(ref);
                }}
                onDragLeave={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                    setDropTarget(null);
                  }
                }}
                onDrop={(event) => {
                  const kind = event.dataTransfer.getData(TRANSITION_DRAG_TYPE);
                  if (kind === "") return;
                  event.preventDefault();
                  dropKind(track, event.clientX, kind);
                }}
              >
                <span className="timeline-track-label" aria-hidden="true">
                  <Icon name={TRACK_ICONS[track.kind]} />
                  {label}
                </span>
                {track.clips.map((clip) => {
                  const ref = { trackId: track.id, clipId: clip.id };
                  const selected = isSelected(selection, ref);
                  const name = clipName(snapshot, clip);
                  const dragging = drag?.active === true && drag.ref.clipId === clip.id;
                  const problem = unavailableById.get(`${track.id}\u0000${clip.id}`);
                  const missing = problem !== undefined;
                  return (
                    <button
                      key={clip.id}
                      type="button"
                      className="timeline-clip"
                      data-clip-id={clip.id}
                      data-selected={selected}
                      data-dragging={dragging}
                      data-missing={missing}
                      aria-pressed={selected}
                      aria-label={`${name}, ${track.kind} clip, ${spokenTime(clip.timelineStartUs)} to ${spokenTime(clipEndUs(clip))}${describeAnimation(clip)}${describeClipSpeed(snapshot, clip)}${describeClipAudio(clip)}${problem === undefined ? "" : `, ${UNAVAILABLE_TEXT[problem.reason]}`}`}
                      style={{
                        position: "absolute",
                        left: usToPx(clip.timelineStartUs, pxPerSecond),
                        width: Math.max(4, usToPx(clip.timelineDurationUs, pxPerSecond)),
                        opacity: dragging ? 0.4 : 1,
                      }}
                      onPointerDown={(event) => beginDrag(event, "move", ref, clip)}
                      onPointerMove={moveDrag}
                      onPointerUp={(event) => void endDrag(event)}
                      onPointerCancel={() => setDrag(null)}
                      onClick={(event) => onClipClick(event, ref)}
                      onKeyDown={onClipKeyDown}
                    >
                      <span
                        className="timeline-trim-handle"
                        data-edge="start"
                        aria-hidden="true"
                        onPointerDown={(event) => beginDrag(event, "trim-start", ref, clip)}
                      />
                      {track.kind === "audio" ? (
                        <ClipWaveform
                          clip={clip}
                          widthPx={usToPx(clip.timelineDurationUs, pxPerSecond)}
                        />
                      ) : track.kind === "video" ? (
                        <ClipFilmstrip clip={clip} />
                      ) : null}
                      <span className="timeline-clip-name">{name}</span>
                      {describeClipSpeed(snapshot, clip) === "" ? null : (
                        <span className="timeline-clip-speed" aria-hidden="true">
                          {Math.round(clipSpeedOf(clip) * 100)}%
                        </span>
                      )}
                      {clip.muted === true ? (
                        <span className="timeline-clip-muted" aria-hidden="true" title="Muted">
                          <Icon name="mute" />
                        </span>
                      ) : null}
                      {(clip.fadeInUs ?? 0) > 0 ? (
                        <span
                          className="timeline-fade"
                          data-edge="in"
                          aria-hidden="true"
                          style={{ width: usToPx(clip.fadeInUs ?? 0, pxPerSecond) }}
                        />
                      ) : null}
                      {(clip.fadeOutUs ?? 0) > 0 ? (
                        <span
                          className="timeline-fade"
                          data-edge="out"
                          aria-hidden="true"
                          style={{ width: usToPx(clip.fadeOutUs ?? 0, pxPerSecond) }}
                        />
                      ) : null}
                      {selected
                        ? (clip.animation?.keyframes ?? []).map((keyframe) => (
                            <span
                              key={`${keyframe.property}-${String(keyframe.atUs)}`}
                              className="timeline-keyframe"
                              data-testid="keyframe-marker"
                              aria-hidden="true"
                              title={`Keyframe: ${keyframe.property} at ${formatTimecode(keyframe.atUs)}`}
                              style={{ left: usToPx(keyframe.atUs, pxPerSecond) }}
                            />
                          ))
                        : null}
                      {problem === undefined ? null : (
                        <span className="timeline-clip-badge" aria-hidden="true">
                          {UNAVAILABLE_TEXT[problem.reason]}
                        </span>
                      )}
                      <span
                        className="timeline-trim-handle"
                        data-edge="end"
                        aria-hidden="true"
                        onPointerDown={(event) => beginDrag(event, "trim-end", ref, clip)}
                      />
                    </button>
                  );
                })}
                {acceptsTransitions(track)
                  ? transitionWindows(track).map((window) => {
                      const { transition } = window;
                      const ref = {
                        trackId: track.id,
                        fromClipId: transition.fromClipId,
                        toClipId: transition.toClipId,
                      };
                      const resizing = edgeDrag?.transition.id === transition.id ? edgeDrag : null;
                      const durationUs = resizing?.durationUs ?? transition.durationUs;
                      const centreUs = (window.startUs + window.endUs) / 2;
                      const startUs =
                        transition.fromClipId !== null && transition.toClipId !== null
                          ? centreUs - durationUs / 2
                          : transition.toClipId !== null
                            ? window.startUs
                            : window.endUs - durationUs;
                      const description = describeTransition({ ...transition, durationUs }, nameOf);
                      const edge = (side: "start" | "end") => (
                        <span
                          className="timeline-transition-edge"
                          data-edge={side}
                          aria-hidden="true"
                          onPointerDown={(event) => {
                            if (event.button !== 0) return;
                            event.stopPropagation();
                            event.currentTarget.setPointerCapture?.(event.pointerId);
                            setEdgeDrag({
                              trackId: track.id,
                              transition,
                              edge: side,
                              pointerId: event.pointerId,
                              durationUs: transition.durationUs,
                            });
                          }}
                          onPointerMove={(event) => {
                            const current = edgeRef.current;
                            if (current === null || current.pointerId !== event.pointerId) return;
                            const requested = durationFromEdge(
                              track,
                              current.transition,
                              current.edge,
                              timeOnRow(track.id, event.clientX),
                            );
                            const max =
                              maxTransitionUs(track, current.transition, snapshot.assets) ?? 0;
                            setEdgeDrag({
                              ...current,
                              durationUs: fitDuration(requested, max).durationUs,
                            });
                          }}
                          onPointerUp={(event) => {
                            const current = edgeRef.current;
                            if (current === null || current.pointerId !== event.pointerId) return;
                            setEdgeDrag(null);
                            if (current.durationUs !== current.transition.durationUs) {
                              saveTransition(current.trackId, {
                                ...current.transition,
                                durationUs: current.durationUs,
                              });
                            }
                          }}
                          onPointerCancel={() => setEdgeDrag(null)}
                        />
                      );
                      return (
                        <div
                          key={`transition-${placeKey(ref)}`}
                          className="timeline-transition"
                          data-transition-id={transition.id}
                          data-selected={samePlace(transitionTarget, ref)}
                          style={{
                            position: "absolute",
                            left: usToPx(startUs, pxPerSecond),
                            width: Math.max(6, usToPx(durationUs, pxPerSecond)),
                          }}
                        >
                          {edge("start")}
                          <button
                            type="button"
                            className="timeline-transition-body"
                            aria-label={description}
                            title={`${description}. Drag an edge to change its length. Delete removes it.`}
                            onClick={() => openTransition(ref)}
                            onKeyDown={(event) => {
                              if (event.key !== "Delete" && event.key !== "Backspace") return;
                              // The Timeline's own Delete would remove the selected clips.
                              event.preventDefault();
                              event.stopPropagation();
                              void store.dispatchCommand({
                                type: "remove_transition",
                                variantId: variant.id,
                                trackId: track.id,
                                transitionId: transition.id,
                              });
                            }}
                          >
                            <Icon name="transition" />
                          </button>
                          {edge("end")}
                        </div>
                      );
                    })
                  : null}
                {dropTarget?.trackId === track.id
                  ? (() => {
                      const cut = track.clips.find((clip) => clip.id === dropTarget.toClipId);
                      return cut === undefined ? null : (
                        <div
                          className="timeline-transition-drop"
                          data-testid="transition-drop-target"
                          aria-hidden="true"
                          style={{
                            position: "absolute",
                            left: usToPx(cut.timelineStartUs, pxPerSecond) - 10,
                            width: 20,
                          }}
                        />
                      );
                    })()
                  : null}
                {ghost === null ? null : (
                  <div
                    className="timeline-clip-ghost"
                    data-testid="drag-ghost"
                    aria-hidden="true"
                    style={{
                      position: "absolute",
                      left: usToPx(ghost.preview.startUs, pxPerSecond),
                      width: Math.max(4, usToPx(ghost.preview.durationUs, pxPerSecond)),
                    }}
                  />
                )}
              </div>
            );
          })}
          {(proposal?.ranges ?? []).map((range) => (
            <div
              key={`${String(range.startUs)}-${String(range.endUs)}`}
              className="timeline-proposal"
              data-testid="timeline-proposal"
              aria-hidden="true"
              style={{
                position: "absolute",
                top: 0,
                bottom: 0,
                left: usToPx(range.startUs, pxPerSecond),
                width: Math.max(2, usToPx(range.endUs - range.startUs, pxPerSecond)),
              }}
            />
          ))}
          <div
            className="timeline-playhead"
            aria-hidden="true"
            style={{ position: "absolute", top: 0, bottom: 0, left: playheadX }}
          />
          {snapX === null ? null : (
            <div
              className="timeline-snap-guide"
              data-testid="snap-guide"
              aria-hidden="true"
              style={{ position: "absolute", top: 0, bottom: 0, left: snapX }}
            />
          )}
        </div>
      </div>
      {edgeDrag === null ? null : (
        <p role="status" aria-live="polite" className="visually-hidden">
          Transition length {formatTimecode(edgeDrag.durationUs)}
        </p>
      )}
      {drag?.active === true ? (
        <p role="status" aria-live="polite" className="visually-hidden">
          {drag.mode === "move" ? "Moving" : "Trimming"} to {formatTimecode(drag.preview.startUs)}
          {drag.snappedTo === null ? "" : ", snapped"}
        </p>
      ) : null}
    </section>
  );
}
