import {
  MAX_ZOOM_RAMP_US,
  MAX_ZOOM_SCALE,
  MIN_ZOOM_SCALE,
  zoomViewAt,
  type ClipV1,
} from "@opencut/contracts";
import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";

import { activeVariant } from "../store/editor-store.js";
import { buildAddZoom } from "../timeline/timeline-edits.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { NumberField } from "./fields.js";

/*
 * The Zoom tab: zoom into part of the picture so small text, code, or menus in a screen
 * recording can be read. Add a zoom at the playhead, then drag its box on the Preview (or
 * type where it goes), and set how far it zooms and how fast it eases in and out. While a
 * zoom is selected and paused, the Preview shows the whole frame with the zoomed part
 * outlined; play to see the zoom. Each change is one undoable edit.
 */

type ZoomContent = Extract<NonNullable<ClipV1["generatedContent"]>, { type: "zoom" }>;

const percent = (fraction: number) => Math.round(fraction * 1000) / 10;

/** The selected Zoom clip, if exactly one clip is selected and it is a zoom. */
export function useSelectedZoom() {
  const snapshot = useEditorState((state) => state.project.snapshot);
  const selection = useEditorState((state) => state.selection.clips);
  const variant = activeVariant(snapshot);
  const ref = selection.length === 1 ? selection[0] : undefined;
  const clip = variant?.tracks
    .find((track) => track.id === ref?.trackId)
    ?.clips.find((item) => item.id === ref?.clipId);
  const content = clip?.generatedContent?.type === "zoom" ? clip.generatedContent : null;
  return variant === undefined || ref === undefined || clip === undefined || content === null
    ? null
    : { variantId: variant.id, trackId: ref.trackId, clip, content };
}

function ZoomEditor({
  variantId,
  trackId,
  clipId,
  content,
}: {
  variantId: string;
  trackId: string;
  clipId: string;
  content: ZoomContent;
}) {
  const { store } = useEditor();
  const apply = (change: Partial<Omit<ZoomContent, "type">>) =>
    void store.dispatchCommand({
      type: "update_zoom",
      variantId,
      trackId,
      clipId,
      center: change.center ?? content.center,
      scale: change.scale ?? content.scale,
      rampUs: change.rampUs ?? content.rampUs,
    });
  return (
    <>
      <fieldset className="text-style-group">
        <legend>Zoom</legend>
        <div className="speed-presets" role="group" aria-label="Zoom presets">
          {[1.5, 2, 3].map((scale) => (
            <button
              key={scale}
              type="button"
              aria-pressed={content.scale === scale}
              onClick={() => apply({ scale })}
            >
              {Math.round(scale * 100)}%
            </button>
          ))}
        </div>
        <NumberField
          label="Zoom (%)"
          value={Math.round(content.scale * 100)}
          min={Math.round(MIN_ZOOM_SCALE * 100)}
          max={MAX_ZOOM_SCALE * 100}
          step={10}
          onCommit={(value) => apply({ scale: value / 100 })}
        />
        <NumberField
          label="Ease in and out (seconds)"
          value={content.rampUs / 1_000_000}
          min={0}
          max={MAX_ZOOM_RAMP_US / 1_000_000}
          step={0.1}
          onCommit={(value) => apply({ rampUs: Math.round(value * 1_000_000) })}
        />
      </fieldset>
      <fieldset className="text-style-group">
        <legend>Where</legend>
        <p className="hint">
          Drag the box on the Preview, or type the centre of the zoomed part in percent of the
          picture, from its top-left corner.
        </p>
        <div className="field-row">
          <NumberField
            label="Across (%)"
            value={percent(content.center.x)}
            min={0}
            max={100}
            step={0.5}
            onCommit={(value) => apply({ center: { ...content.center, x: value / 100 } })}
          />
          <NumberField
            label="Down (%)"
            value={percent(content.center.y)}
            min={0}
            max={100}
            step={0.5}
            onCommit={(value) => apply({ center: { ...content.center, y: value / 100 } })}
          />
        </div>
        <p className="hint">
          While the zoom is selected, the paused Preview shows the whole picture with the zoomed
          part outlined. Play to see the zoom. Trim it on the Timeline to set how long it lasts.
        </p>
      </fieldset>
    </>
  );
}

export function ZoomPanel() {
  const { store } = useEditor();
  const selected = useSelectedZoom();
  const [error, setError] = useState<string | null>(null);

  async function add(): Promise<void> {
    setError(null);
    const current = store.getState().project.snapshot;
    if (current === null) return;
    const result = buildAddZoom(current, store.getState().playheadUs, {
      clipId: store.newId(),
      trackId: store.newId(),
    });
    if (!result.ok) {
      setError(result.reason);
      return;
    }
    for (const command of result.commands) {
      if (!(await store.dispatchCommand(command))) return;
    }
    const added = result.commands.at(-1);
    if (added?.type === "add_clip") {
      store.setSelection([{ trackId: result.trackId, clipId: added.clip.id }]);
    }
  }

  return (
    <section aria-labelledby="zoom-heading" className="zoom-panel">
      <h3 id="zoom-heading">Zoom</h3>
      <div className="actions">
        <button type="button" className="button-large" onClick={() => void add()}>
          Add zoom at playhead
        </button>
      </div>
      {error !== null ? (
        <p role="alert" className="inline-alert">
          {error}
        </p>
      ) : null}
      {selected !== null ? (
        <ZoomEditor
          key={`${selected.trackId}:${selected.clip.id}`}
          variantId={selected.variantId}
          trackId={selected.trackId}
          clipId={selected.clip.id}
          content={selected.content}
        />
      ) : (
        <p className="hint" data-testid="zoom-selection-hint">
          Make small text, code, or menus readable: add a zoom at the playhead, then drag its box to
          the part to show. It zooms the main video (not captions, titles or a webcam above it) for
          4 seconds; trim it to change that. Select a zoom on the Timeline to change it.
        </p>
      )}
    </section>
  );
}

/**
 * The selected zoom's area on the Preview, while paused and inside the zoom: a box that can
 * be dragged to move where the zoom goes.
 */
export function ZoomOutline() {
  const { store } = useEditor();
  const selected = useSelectedZoom();
  const playheadUs = useEditorState((state) => state.playheadUs);
  const playing = useEditorState((state) => state.preview.status === "playing");
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const start = useRef<{ pointerX: number; pointerY: number; x: number; y: number } | null>(null);
  if (selected === null || playing) return null;
  const { clip, content } = selected;
  if (
    playheadUs < clip.timelineStartUs ||
    playheadUs >= clip.timelineStartUs + clip.timelineDurationUs
  ) {
    return null;
  }
  const center = drag ?? content.center;
  // The part shown while the zoom holds.
  const view = zoomViewAt(
    { ...content, center, rampUs: 0 },
    clip.timelineDurationUs / 2,
    clip.timelineDurationUs,
  );
  const fraction = (event: ReactPointerEvent<HTMLDivElement>) => {
    const box = event.currentTarget.parentElement?.getBoundingClientRect();
    return box === undefined || box.width === 0 || box.height === 0
      ? null
      : { width: box.width, height: box.height, x: event.clientX, y: event.clientY };
  };
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  return (
    <div
      className="zoom-outline"
      data-testid="zoom-outline"
      role="presentation"
      title="Drag to choose where to zoom"
      style={{
        left: `${String(view.x * 100)}%`,
        top: `${String(view.y * 100)}%`,
        width: `${String(view.width * 100)}%`,
        height: `${String(view.height * 100)}%`,
      }}
      onPointerDown={(event) => {
        event.preventDefault();
        event.currentTarget.setPointerCapture?.(event.pointerId);
        start.current = { pointerX: event.clientX, pointerY: event.clientY, ...center };
      }}
      onPointerMove={(event) => {
        const origin = start.current;
        const size = fraction(event);
        if (origin === null || size === null) return;
        setDrag({
          x: clamp(origin.x + (event.clientX - origin.pointerX) / size.width),
          y: clamp(origin.y + (event.clientY - origin.pointerY) / size.height),
        });
      }}
      onPointerUp={() => {
        const moved = drag;
        start.current = null;
        setDrag(null);
        if (moved === null) return;
        // Stored as the centre the view actually shows, so the box stays where it was let go.
        const shown = { x: view.x + view.width / 2, y: view.y + view.height / 2 };
        void store.dispatchCommand({
          type: "update_zoom",
          variantId: selected.variantId,
          trackId: selected.trackId,
          clipId: clip.id,
          center: { x: Math.round(shown.x * 1000) / 1000, y: Math.round(shown.y * 1000) / 1000 },
          scale: content.scale,
          rampUs: content.rampUs,
        });
      }}
    >
      <span className="zoom-outline-label">{Math.round(content.scale * 100)}%</span>
    </div>
  );
}
