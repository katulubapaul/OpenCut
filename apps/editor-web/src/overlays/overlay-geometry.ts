import type {
  ClipV1,
  ProjectSnapshotV1,
  TimelineVariantV1,
  VisualTransform,
} from "@opencut/contracts";
import { IDENTITY_TRANSFORM, placeLayer, PREVIEW_CANVAS_SIZES } from "@opencut/preview-engine";
import { SAFE_ZONES } from "@opencut/timeline-core";

import { textStyleOf } from "../text/text-styling.js";

/*
 * Geometry of overlays on the Preview canvas (Requirement 6): where the selected Text
 * Overlay or picture sits, and how moving, resizing, rotating, and nudging change its
 * transform. All values are in Preview canvas units (1920 x 1080 or 1080 x 1920); a
 * transform's x and y move the centre by a share of the canvas, as the compositor reads
 * them.
 */

export interface OverlayRef {
  readonly trackId: string;
  readonly clipId: string;
}

export interface CanvasSize {
  readonly width: number;
  readonly height: number;
}

/** A box around an overlay: its centre, its size before rotation, and its rotation. */
export interface OverlayBox {
  readonly centerX: number;
  readonly centerY: number;
  readonly width: number;
  readonly height: number;
  readonly rotationDeg: number;
}

/** The size a Text Overlay's text takes at scale 1 (lines and spacing, no box). */
export type TextMeasure = (
  clip: ClipV1,
  canvasWidth: number,
) => {
  width: number;
  height: number;
};

export interface OverlayTarget {
  readonly ref: OverlayRef;
  readonly clip: ClipV1;
  readonly kind: "text" | "picture";
  readonly canvas: CanvasSize;
  readonly transform: VisualTransform;
  readonly opacity: number;
  /** Size at scale 1, before rotation. */
  readonly baseSize: { readonly width: number; readonly height: number };
  /** For pictures: the source size, so crops and fitting are applied as the compositor does. */
  readonly source: { readonly width: number; readonly height: number } | null;
}

export function canvasOf(variant: Pick<TimelineVariantV1, "aspectRatio">): CanvasSize {
  return PREVIEW_CANVAS_SIZES[variant.aspectRatio];
}

/** The overlay at `ref` (a Text Overlay or a picture or video on a graphics Track). */
export function overlayTarget(
  snapshot: ProjectSnapshotV1,
  variant: TimelineVariantV1,
  ref: OverlayRef,
  measure: TextMeasure,
): OverlayTarget | null {
  const track = variant.tracks.find((item) => item.id === ref.trackId);
  const clip = track?.clips.find((item) => item.id === ref.clipId);
  if (track === undefined || clip === undefined || track.kind !== "graphic") return null;
  const canvas = canvasOf(variant);
  const transform = clip.transform ?? IDENTITY_TRANSFORM;
  const opacity = clip.opacity ?? 1;
  const style = textStyleOf(clip);
  if (style !== null) {
    const measured = measure(clip, canvas.width);
    const pad = style.box?.paddingPx ?? 0;
    return {
      ref,
      clip,
      kind: "text",
      canvas,
      transform,
      opacity,
      baseSize: { width: measured.width + 2 * pad, height: measured.height + 2 * pad },
      source: null,
    };
  }
  if (clip.assetId === null) return null;
  const asset = snapshot.assets[clip.assetId];
  const stream = asset?.probe.streams.find(
    (item) => item.kind === "video" && item.width !== null && item.height !== null,
  );
  if (stream?.width == null || stream.height == null) return null;
  const placed = placeLayer(stream.width, stream.height, canvas, {
    ...transform,
    scale: 1,
  });
  if (placed === null) return null;
  return {
    ref,
    clip,
    kind: "picture",
    canvas,
    transform,
    opacity,
    baseSize: { width: placed.width, height: placed.height },
    source: { width: stream.width, height: stream.height },
  };
}

/** The box of an overlay with a transform (its own by default). */
export function boxOf(target: OverlayTarget, transform = target.transform): OverlayBox {
  return {
    centerX: target.canvas.width / 2 + transform.x * target.canvas.width,
    centerY: target.canvas.height / 2 + transform.y * target.canvas.height,
    width: target.baseSize.width * transform.scale,
    height: target.baseSize.height * transform.scale,
    rotationDeg: transform.rotationDeg,
  };
}

/** The upright rectangle a rotated box covers. */
export function boundsOf(box: OverlayBox): {
  left: number;
  top: number;
  right: number;
  bottom: number;
} {
  const radians = (box.rotationDeg * Math.PI) / 180;
  const halfWidth =
    (Math.abs(Math.cos(radians)) * box.width + Math.abs(Math.sin(radians)) * box.height) / 2;
  const halfHeight =
    (Math.abs(Math.sin(radians)) * box.width + Math.abs(Math.cos(radians)) * box.height) / 2;
  return {
    left: box.centerX - halfWidth,
    top: box.centerY - halfHeight,
    right: box.centerX + halfWidth,
    bottom: box.centerY + halfHeight,
  };
}

/** True when a canvas point is inside a (rotated) box. */
export function boxContains(box: OverlayBox, x: number, y: number): boolean {
  const radians = (-box.rotationDeg * Math.PI) / 180;
  const dx = x - box.centerX;
  const dy = y - box.centerY;
  const localX = dx * Math.cos(radians) - dy * Math.sin(radians);
  const localY = dx * Math.sin(radians) + dy * Math.cos(radians);
  return Math.abs(localX) <= box.width / 2 && Math.abs(localY) <= box.height / 2;
}

export interface Guide {
  readonly axis: "x" | "y";
  /** Canvas units. */
  readonly at: number;
  readonly label: string;
}

/** Lines an overlay snaps to: the canvas centre lines and edges, and the Safe Zone edges. */
export function guidesFor(
  variant: Pick<TimelineVariantV1, "aspectRatio" | "safeZonePreset">,
): Guide[] {
  const canvas = canvasOf(variant);
  const safe = SAFE_ZONES[variant.safeZonePreset].safe;
  return [
    { axis: "x", at: canvas.width / 2, label: "centre" },
    { axis: "y", at: canvas.height / 2, label: "middle" },
    { axis: "x", at: 0, label: "left edge" },
    { axis: "x", at: canvas.width, label: "right edge" },
    { axis: "y", at: 0, label: "top edge" },
    { axis: "y", at: canvas.height, label: "bottom edge" },
    { axis: "x", at: safe.left * canvas.width, label: "safe zone left" },
    { axis: "x", at: safe.right * canvas.width, label: "safe zone right" },
    { axis: "y", at: safe.top * canvas.height, label: "safe zone top" },
    { axis: "y", at: safe.bottom * canvas.height, label: "safe zone bottom" },
  ];
}

/**
 * Snaps a moved box: on each axis, the nearest of its sides and centre within
 * `threshold` of a guide lines up with it. Returns the offset to add and the guides hit.
 */
export function snapBox(
  box: OverlayBox,
  guides: readonly Guide[],
  threshold: number,
): { dx: number; dy: number; hits: Guide[] } {
  const bounds = boundsOf(box);
  const pick = (axis: "x" | "y", points: readonly number[]) => {
    let best: { delta: number; guide: Guide } | null = null;
    for (const guide of guides) {
      if (guide.axis !== axis) continue;
      for (const point of points) {
        const delta = guide.at - point;
        if (
          Math.abs(delta) <= threshold &&
          (best === null || Math.abs(delta) < Math.abs(best.delta))
        ) {
          best = { delta, guide };
        }
      }
    }
    return best;
  };
  const x = pick("x", [box.centerX, bounds.left, bounds.right]);
  const y = pick("y", [box.centerY, bounds.top, bounds.bottom]);
  return {
    dx: x?.delta ?? 0,
    dy: y?.delta ?? 0,
    hits: [x?.guide, y?.guide].filter((guide): guide is Guide => guide !== undefined),
  };
}

const round = (value: number, places: number) => {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
};

/** A transform moved by canvas units, with its centre at the box centre given. */
export function movedTo(
  target: OverlayTarget,
  transform: VisualTransform,
  centerX: number,
  centerY: number,
): VisualTransform {
  return {
    ...transform,
    x: round((centerX - target.canvas.width / 2) / target.canvas.width, 8),
    y: round((centerY - target.canvas.height / 2) / target.canvas.height, 8),
  };
}

export const MIN_SCALE = 0.05;
export const MAX_SCALE = 20;

/** The scale when a corner handle is dragged from `start` to `point` (canvas units). */
export function scaledByDrag(
  target: OverlayTarget,
  transform: VisualTransform,
  start: { x: number; y: number },
  point: { x: number; y: number },
): VisualTransform {
  const box = boxOf(target, transform);
  const before = Math.hypot(start.x - box.centerX, start.y - box.centerY);
  const after = Math.hypot(point.x - box.centerX, point.y - box.centerY);
  if (before === 0) return transform;
  const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, (transform.scale * after) / before));
  return { ...transform, scale: round(scale, 4) };
}

/** Angles a rotation snaps to when within this many degrees. */
export const ROTATION_SNAP_DEG = 4;

/**
 * The rotation when the rotate handle is dragged from `start` to `point` around the box
 * centre. It snaps to multiples of 45 degrees nearby, and to every 15 degrees when `stepped`.
 */
export function rotatedByDrag(
  target: OverlayTarget,
  transform: VisualTransform,
  start: { x: number; y: number },
  point: { x: number; y: number },
  stepped: boolean,
): VisualTransform {
  const box = boxOf(target, transform);
  const angle = (p: { x: number; y: number }) =>
    (Math.atan2(p.y - box.centerY, p.x - box.centerX) * 180) / Math.PI;
  let rotation = transform.rotationDeg + angle(point) - angle(start);
  rotation = ((((rotation + 180) % 360) + 360) % 360) - 180;
  const step = stepped ? 15 : 45;
  const nearest = Math.round(rotation / step) * step;
  if (stepped || Math.abs(nearest - rotation) <= ROTATION_SNAP_DEG) rotation = nearest;
  return { ...transform, rotationDeg: round(rotation === -180 ? 180 : rotation, 2) };
}

/** A transform moved by whole canvas pixels, as arrow keys move it. */
export function nudged(
  target: OverlayTarget,
  transform: VisualTransform,
  dxPx: number,
  dyPx: number,
): VisualTransform {
  const box = boxOf(target, transform);
  return movedTo(target, transform, box.centerX + dxPx, box.centerY + dyPx);
}

/** The topmost overlay under a canvas point, from overlays in drawing order. */
export function overlayAt(
  targets: readonly OverlayTarget[],
  x: number,
  y: number,
): OverlayTarget | null {
  for (let index = targets.length - 1; index >= 0; index -= 1) {
    const target = targets[index];
    if (target !== undefined && boxContains(boxOf(target), x, y)) return target;
  }
  return null;
}
