import type { VisualTransform } from "@opencut/contracts";
import { compositionTrackOrder } from "@opencut/preview-engine";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";

import {
  boxOf,
  canvasOf,
  guidesFor,
  movedTo,
  nudged,
  overlayAt,
  overlayTarget,
  rotatedByDrag,
  scaledByDrag,
  snapBox,
  type Guide,
  type OverlayTarget,
} from "../overlays/overlay-geometry.js";
import { keyframedTransform, placementAt, placementCommands } from "../overlays/animation-edit.js";
import { measureTextOverlay } from "../overlays/text-measure.js";
import { activeVariant } from "../store/editor-store.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { useInspector } from "./Inspector.js";
import { clipName } from "./Timeline.js";

/*
 * Handles on the Preview for the selected overlay (Requirements 6.1 to 6.4): drag the
 * frame to move it, a corner to resize it, and the round handle to rotate it. While
 * moving, it snaps to the canvas centre lines and edges and to the Safe Zone, and shows
 * the guide. The Preview shows the overlay at its new place during the drag, and one edit
 * is made when the drag ends. With the frame focused, arrow keys move it by 1 pixel
 * (10 with Shift), also as one edit once the keys rest. Clicking an overlay in the
 * Preview selects it; double-clicking text opens it in the Text tab.
 */

/** Snapping distance on screen. */
const SNAP_PX = 8;
/** Arrow-key nudges within this time make one edit. */
const NUDGE_SETTLE_MS = 500;

type Gesture = "move" | "scale" | "rotate";

interface Drag {
  readonly gesture: Gesture;
  readonly pointerId: number;
  readonly target: OverlayTarget;
  /** Where the overlay was when the drag began (with its Keyframes). */
  readonly from: VisualTransform;
  /** Canvas units per screen pixel. */
  readonly unitsPerPx: number;
  readonly startClient: { x: number; y: number };
  readonly startCanvas: { x: number; y: number };
  readonly moved: boolean;
}

const percent = (value: number) => `${String(Math.round(value * 100_000) / 1_000)}%`;

export function OverlayHandles() {
  const { store } = useEditor();
  const inspector = useInspector();
  const snapshot = useEditorState((state) => state.project.snapshot);
  const selection = useEditorState((state) => state.selection.clips);
  const playheadUs = useEditorState((state) => state.playheadUs);
  const draft = useEditorState((state) => state.overlayDraft);
  const playing = useEditorState(
    (state) => state.preview.status === "playing" || state.animationPreview !== null,
  );
  const layerRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<Drag | null>(null);
  const [guides, setGuides] = useState<readonly Guide[]>([]);
  const [announcement, setAnnouncement] = useState("");
  const nudgeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (nudgeTimer.current !== null) clearTimeout(nudgeTimer.current);
    },
    [],
  );

  const variant = activeVariant(snapshot);
  if (snapshot === null || variant === undefined || playing) return null;
  const canvas = canvasOf(variant);

  // Overlays on screen now, in drawing order, for selecting by clicking.
  const visible: OverlayTarget[] = compositionTrackOrder(variant.tracks).flatMap((track) =>
    track.kind !== "graphic"
      ? []
      : [...track.clips]
          .sort((a, b) => a.timelineStartUs - b.timelineStartUs || a.id.localeCompare(b.id))
          .filter(
            (clip) =>
              playheadUs >= clip.timelineStartUs &&
              playheadUs < clip.timelineStartUs + clip.timelineDurationUs,
          )
          .flatMap((clip) => {
            const target = overlayTarget(
              snapshot,
              variant,
              { trackId: track.id, clipId: clip.id },
              measureTextOverlay,
            );
            return target === null ? [] : [target];
          }),
  );
  const ref = selection.length === 1 ? selection[0] : undefined;
  const selected =
    ref === undefined
      ? undefined
      : visible.find(
          (target) => target.ref.trackId === ref.trackId && target.ref.clipId === ref.clipId,
        );
  // Time in the selected Clip: keyframed placement is shown and edited at the playhead.
  const atUs = selected === undefined ? 0 : Math.max(0, playheadUs - selected.clip.timelineStartUs);
  const shown =
    selected === undefined
      ? null
      : draft !== null &&
          draft.trackId === selected.ref.trackId &&
          draft.clipId === selected.ref.clipId
        ? { transform: draft.shown, opacity: draft.opacity }
        : {
            transform: keyframedTransform(selected.clip, selected.transform, atUs),
            opacity: selected.opacity,
          };

  const layerRect = () => layerRef.current?.getBoundingClientRect() ?? null;
  const toCanvas = (clientX: number, clientY: number) => {
    const rect = layerRect();
    if (rect === null || rect.width === 0) return null;
    return {
      x: ((clientX - rect.left) / rect.width) * canvas.width,
      y: ((clientY - rect.top) / rect.height) * canvas.height,
      unitsPerPx: canvas.width / rect.width,
    };
  };

  /** Shows the overlay placed at `placed` in the Preview, before any edit. */
  const preview = (target: OverlayTarget, placed: VisualTransform, opacity: number) => {
    const result = placementAt(target.clip, target.transform, placed, atUs);
    store.setOverlayDraft({
      trackId: target.ref.trackId,
      clipId: target.ref.clipId,
      transform: result.transform,
      opacity,
      animation: result.animation,
      shown: placed,
    });
  };

  const commit = (target: OverlayTarget, placed: VisualTransform, opacity: number) => {
    for (const command of placementCommands(
      variant.id,
      target.ref,
      target.clip,
      target.transform,
      placed,
      opacity,
      atUs,
    )) {
      void store.dispatchCommand(command);
    }
    // The edit shows at once (optimistically), so the draft can go.
    store.setOverlayDraft(null);
  };

  const begin = (event: ReactPointerEvent<HTMLElement>, gesture: Gesture) => {
    if (selected === undefined || shown === null || event.button !== 0) return;
    const point = toCanvas(event.clientX, event.clientY);
    if (point === null) return;
    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    dragRef.current = {
      gesture,
      pointerId: event.pointerId,
      target: selected,
      from: shown.transform,
      unitsPerPx: point.unitsPerPx,
      startClient: { x: event.clientX, y: event.clientY },
      startCanvas: { x: point.x, y: point.y },
      moved: false,
    };
  };

  const move = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    const point = toCanvas(event.clientX, event.clientY);
    if (point === null) return;
    if (
      !drag.moved &&
      Math.hypot(event.clientX - drag.startClient.x, event.clientY - drag.startClient.y) < 2
    ) {
      return;
    }
    dragRef.current = { ...drag, moved: true };
    const { target, from } = drag;
    let transform = from;
    let hits: Guide[] = [];
    if (drag.gesture === "move") {
      const box = boxOf(target, from);
      const centerX = box.centerX + point.x - drag.startCanvas.x;
      const centerY = box.centerY + point.y - drag.startCanvas.y;
      transform = movedTo(target, from, centerX, centerY);
      if (!event.altKey) {
        // Alt turns snapping off for fine placement.
        const snapped = snapBox(
          boxOf(target, transform),
          guidesFor(variant),
          SNAP_PX * drag.unitsPerPx,
        );
        transform = movedTo(target, transform, centerX + snapped.dx, centerY + snapped.dy);
        hits = snapped.hits;
      }
    } else if (drag.gesture === "scale") {
      transform = scaledByDrag(target, from, drag.startCanvas, point);
    } else {
      transform = rotatedByDrag(target, from, drag.startCanvas, point, event.shiftKey);
    }
    setGuides(hits);
    preview(target, transform, target.opacity);
  };

  const end = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setGuides([]);
    const latest = store.getState().overlayDraft;
    if (!drag.moved || latest === null) {
      store.setOverlayDraft(null);
      return;
    }
    commit(drag.target, latest.shown, latest.opacity);
    setAnnouncement(describePlacement(latest.shown, canvas));
  };

  const onKeyDown = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (selected === undefined || shown === null) return;
    if (event.key === "Enter" && selected.kind === "text") {
      event.preventDefault();
      editText();
      return;
    }
    const step = event.shiftKey ? 10 : 1;
    const delta =
      event.key === "ArrowLeft"
        ? [-step, 0]
        : event.key === "ArrowRight"
          ? [step, 0]
          : event.key === "ArrowUp"
            ? [0, -step]
            : event.key === "ArrowDown"
              ? [0, step]
              : null;
    if (delta === null) return;
    // The arrow keys move the overlay here, not the playhead.
    event.preventDefault();
    event.stopPropagation();
    const transform = nudged(selected, shown.transform, delta[0] ?? 0, delta[1] ?? 0);
    preview(selected, transform, shown.opacity);
    setAnnouncement(describePlacement(transform, canvas));
    if (nudgeTimer.current !== null) clearTimeout(nudgeTimer.current);
    nudgeTimer.current = setTimeout(() => {
      nudgeTimer.current = null;
      const latest = store.getState().overlayDraft;
      if (latest !== null) commit(selected, latest.shown, latest.opacity);
    }, NUDGE_SETTLE_MS);
  };

  const editText = () => {
    inspector?.show("text");
    const field = document.querySelector<HTMLTextAreaElement>("textarea[data-text-editor]");
    field?.focus();
    field?.select();
  };

  const box = selected === undefined || shown === null ? null : boxOf(selected, shown.transform);
  const name =
    selected === undefined ? "" : clipName(snapshot, selected.clip).replace(/\s+/g, " ").trim();

  return (
    <div
      ref={layerRef}
      className="overlay-layer"
      data-testid="overlay-layer"
      onPointerDown={(event) => {
        // A click on the picture selects the overlay under it.
        if (event.button !== 0 || event.target !== event.currentTarget) return;
        const point = toCanvas(event.clientX, event.clientY);
        if (point === null) return;
        // Hit-test where each overlay is now, with its Keyframes.
        const placedNow = visible.map((target) => ({
          ...target,
          transform: keyframedTransform(
            target.clip,
            target.transform,
            playheadUs - target.clip.timelineStartUs,
          ),
        }));
        const hit = overlayAt(placedNow, point.x, point.y);
        if (hit !== null) {
          store.setSelection([hit.ref]);
        } else if (selected !== undefined) {
          store.setSelection([]);
        }
      }}
    >
      {guides.map((guide) => (
        <div
          key={`${guide.axis}-${String(guide.at)}`}
          className="overlay-guide"
          data-axis={guide.axis}
          data-testid="overlay-guide"
          aria-hidden="true"
          style={
            guide.axis === "x"
              ? { left: percent(guide.at / canvas.width) }
              : { top: percent(guide.at / canvas.height) }
          }
        />
      ))}
      {box === null || selected === undefined ? null : (
        <div
          className="overlay-frame"
          data-testid="overlay-frame"
          role="group"
          tabIndex={0}
          aria-roledescription="overlay"
          aria-label={`${name}, ${selected.kind === "text" ? "text" : "picture"}. Drag to move it, a corner to resize it, the round handle to rotate it. Arrow keys move it by 1 pixel, with Shift by 10.${selected.kind === "text" ? " Enter edits the text." : ""}`}
          style={{
            left: percent(box.centerX / canvas.width),
            top: percent(box.centerY / canvas.height),
            width: percent(box.width / canvas.width),
            height: percent(box.height / canvas.height),
            transform: `translate(-50%, -50%) rotate(${String(box.rotationDeg)}deg)`,
          }}
          onPointerDown={(event) => begin(event, "move")}
          onPointerMove={move}
          onPointerUp={end}
          onPointerCancel={() => {
            dragRef.current = null;
            setGuides([]);
            store.setOverlayDraft(null);
          }}
          onDoubleClick={() => {
            if (selected.kind === "text") editText();
          }}
          onKeyDown={onKeyDown}
        >
          {(["nw", "ne", "sw", "se"] as const).map((corner) => (
            <span
              key={corner}
              className="overlay-handle"
              data-corner={corner}
              aria-hidden="true"
              onPointerDown={(event) => begin(event, "scale")}
              onPointerMove={move}
              onPointerUp={end}
            />
          ))}
          <span
            className="overlay-rotate"
            data-testid="overlay-rotate"
            aria-hidden="true"
            onPointerDown={(event) => begin(event, "rotate")}
            onPointerMove={move}
            onPointerUp={end}
          />
        </div>
      )}
      <p className="visually-hidden" role="status" aria-live="polite">
        {announcement}
      </p>
    </div>
  );
}

/** "At 120, -40 pixels from the centre, 150% size, rotated 15 degrees." */
export function describePlacement(
  transform: VisualTransform,
  canvas: { width: number; height: number },
): string {
  const x = Math.round(transform.x * canvas.width);
  const y = Math.round(transform.y * canvas.height);
  const rotation = Math.round(transform.rotationDeg * 10) / 10;
  return `At ${String(x)}, ${String(y)} pixels from the centre, ${String(Math.round(transform.scale * 100))}% size${rotation === 0 ? "" : `, rotated ${String(rotation)} degrees`}.`;
}
