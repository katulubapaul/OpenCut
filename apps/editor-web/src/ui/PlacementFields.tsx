import type { TimelineVariantV1, VisualTransform } from "@opencut/contracts";
import { IDENTITY_TRANSFORM } from "@opencut/preview-engine";

import { canvasOf, MAX_SCALE, MIN_SCALE, type OverlayRef } from "../overlays/overlay-geometry.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { NumberField } from "./fields.js";

/*
 * Numeric placement of an overlay (Requirements 6.4, 6.5): position from the canvas
 * centre in pixels, size, rotation, and opacity. Each field applies as one edit, the same
 * edit the Preview handles make.
 */

export function PlacementFields({
  variant,
  target,
}: {
  variant: TimelineVariantV1;
  target: OverlayRef;
}) {
  const { store } = useEditor();
  const draft = useEditorState((state) => state.overlayDraft);
  const clip = variant.tracks
    .find((track) => track.id === target.trackId)
    ?.clips.find((item) => item.id === target.clipId);
  if (clip === undefined) return null;
  const canvas = canvasOf(variant);
  const dragging = draft?.trackId === target.trackId && draft.clipId === target.clipId;
  const transform = dragging ? draft.transform : (clip.transform ?? IDENTITY_TRANSFORM);
  const opacity = dragging ? draft.opacity : (clip.opacity ?? 1);
  const set = (next: Partial<VisualTransform>, nextOpacity = opacity) =>
    void store.dispatchCommand({
      type: "set_clip_transform",
      variantId: variant.id,
      trackId: target.trackId,
      clipId: target.clipId,
      transform: { ...transform, ...next },
      opacity: nextOpacity,
    });
  return (
    <fieldset className="text-style-group" data-testid="placement-fields">
      <legend>Placement</legend>
      <div className="field-row">
        <NumberField
          label="Across (pixels from centre)"
          value={transform.x * canvas.width}
          min={-canvas.width}
          max={canvas.width}
          onCommit={(value) => set({ x: value / canvas.width })}
        />
        <NumberField
          label="Down (pixels from centre)"
          value={transform.y * canvas.height}
          min={-canvas.height}
          max={canvas.height}
          onCommit={(value) => set({ y: value / canvas.height })}
        />
      </div>
      <div className="field-row">
        <NumberField
          label="Size (%)"
          value={transform.scale * 100}
          min={MIN_SCALE * 100}
          max={MAX_SCALE * 100}
          step={5}
          onCommit={(value) => set({ scale: value / 100 })}
        />
        <NumberField
          label="Rotation (degrees)"
          value={transform.rotationDeg}
          min={-180}
          max={180}
          onCommit={(rotationDeg) => set({ rotationDeg })}
        />
        <NumberField
          label="Opacity (%)"
          value={opacity * 100}
          min={0}
          max={100}
          step={5}
          onCommit={(value) => set({}, value / 100)}
        />
      </div>
      <p className="hint">
        You can also drag it in the Preview. With it selected there, arrow keys move it by 1 pixel,
        or 10 with Shift.
      </p>
    </fieldset>
  );
}
