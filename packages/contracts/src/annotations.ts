/*
 * Annotations: arrows, boxes, circles, highlighter marks, spotlights and numbered step
 * badges drawn over a lesson to point at things. Each is set by two points on the canvas
 * (fractions of its width and height): an arrow runs from the first to the second; every
 * other shape fills the rectangle between them. The Preview and the export draw them
 * with the same code.
 */

export const ANNOTATION_SHAPES = [
  "arrow",
  "box",
  "circle",
  "highlight",
  "spotlight",
  "step",
] as const;
export type AnnotationShape = (typeof ANNOTATION_SHAPES)[number];

/** Thickest line, in pixels of the Timeline's canvas (1920 wide in 16:9). */
export const MAX_ANNOTATION_STROKE_PX = 40;

/** How long an arrow takes to draw itself from its tail to its tip. */
export const ARROW_DRAW_US = 300_000;

/** How far an arrow has drawn itself `atUs` after it appears: 0 to 1. Other shapes: 1. */
export function annotationProgress(shape: AnnotationShape, atUs: number): number {
  if (shape !== "arrow") return 1;
  const t = Math.min(1, Math.max(0, atUs / ARROW_DRAW_US));
  // Ease out: quick at first, settling on the tip.
  return 1 - (1 - t) ** 3;
}

/** The rectangle between the two points, as fractions of the canvas. */
export function annotationBox(points: {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}): { x: number; y: number; width: number; height: number } {
  const x = Math.min(points.x1, points.x2);
  const y = Math.min(points.y1, points.y2);
  return { x, y, width: Math.abs(points.x2 - points.x1), height: Math.abs(points.y2 - points.y1) };
}

/** An annotation's own settings, without the `type` it has as a Clip's content. */
export interface AnnotationSettings {
  readonly shape: AnnotationShape;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly color: string;
  readonly strokeWidthPx: number;
  readonly label: string;
}

export function annotationSettings(content: AnnotationSettings): AnnotationSettings {
  const { shape, x1, y1, x2, y2, color, strokeWidthPx, label } = content;
  return { shape, x1, y1, x2, y2, color, strokeWidthPx, label };
}
