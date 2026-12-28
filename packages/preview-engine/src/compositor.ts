import type { CaptionStyle, VisualTransform } from "./contract-types.js";
import {
  isMediaLayer,
  type MediaLayer,
  type PreviewComposition,
  type TextLayer,
} from "./composition.js";

/*
 * Canvas composition. Draws a PreviewComposition onto a 2D context in layer order.
 *
 * VisualTransform meaning (render-graph must use the same rules):
 * - Crops remove a fraction of the source from each side before anything else.
 * - The cropped source is fitted inside the canvas ("contain"), then multiplied by
 *   `scale`.
 * - `x` and `y` move the layer's center from the canvas center by a fraction of the
 *   canvas width and height (0.5 moves it by half the canvas, to the edge).
 * - `rotationDeg` rotates clockwise around the layer's center.
 * A null transform is the identity: centered, contained, uncropped.
 *
 * Coordinates are in full-resolution canvas units (1920x1080 or 1080x1920). The context
 * is scaled once for lower Preview qualities, so quality never changes layout.
 */

export const IDENTITY_TRANSFORM: VisualTransform = {
  x: 0,
  y: 0,
  scale: 1,
  rotationDeg: 0,
  cropTop: 0,
  cropRight: 0,
  cropBottom: 0,
  cropLeft: 0,
};

export interface Canvas2DLike {
  fillStyle: unknown;
  font: string;
  textAlign: string;
  textBaseline: string;
  save(): void;
  restore(): void;
  setTransform(a: number, b: number, c: number, d: number, e: number, f: number): void;
  translate(x: number, y: number): void;
  rotate(angle: number): void;
  fillRect(x: number, y: number, width: number, height: number): void;
  drawImage(
    image: unknown,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    dx: number,
    dy: number,
    dw: number,
    dh: number,
  ): void;
  fillText(text: string, x: number, y: number): void;
  measureText(text: string): { width: number };
}

/** A decoded frame with its pixel size. */
export interface DrawableFrame {
  readonly image: unknown;
  readonly width: number;
  readonly height: number;
}

export interface LayerPlacement {
  /** Source rectangle after cropping. */
  readonly sx: number;
  readonly sy: number;
  readonly sw: number;
  readonly sh: number;
  /** Destination size and center in canvas units. */
  readonly width: number;
  readonly height: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly rotationRad: number;
}

/** Where a source of `sourceWidth` x `sourceHeight` lands. Null when cropped away. */
export function placeLayer(
  sourceWidth: number,
  sourceHeight: number,
  canvas: { readonly width: number; readonly height: number },
  transform: VisualTransform | null,
): LayerPlacement | null {
  const t = transform ?? IDENTITY_TRANSFORM;
  const keepX = 1 - t.cropLeft - t.cropRight;
  const keepY = 1 - t.cropTop - t.cropBottom;
  if (keepX <= 0 || keepY <= 0 || sourceWidth <= 0 || sourceHeight <= 0) return null;
  const sw = sourceWidth * keepX;
  const sh = sourceHeight * keepY;
  const fit = Math.min(canvas.width / sw, canvas.height / sh) * t.scale;
  return {
    sx: sourceWidth * t.cropLeft,
    sy: sourceHeight * t.cropTop,
    sw,
    sh,
    width: sw * fit,
    height: sh * fit,
    centerX: canvas.width / 2 + t.x * canvas.width,
    centerY: canvas.height / 2 + t.y * canvas.height,
    rotationRad: (t.rotationDeg * Math.PI) / 180,
  };
}

export const DEFAULT_CAPTION_STYLE: CaptionStyle = {
  fontFamily: "sans-serif",
  fontSizePx: 48,
  color: "#ffffff",
  backgroundColor: "rgba(0, 0, 0, 0.6)",
  align: "center",
};

/** Caption boxes sit this far above the bottom edge, as a share of canvas height. */
export const CAPTION_BOTTOM_MARGIN = 0.08;
/** Text wraps at this share of the canvas width. */
export const TEXT_MAX_WIDTH = 0.9;

/** Greedy word wrap; words longer than the width get their own line. */
export function wrapText(
  context: Pick<Canvas2DLike, "measureText">,
  text: string,
  maxWidth: number,
): string[] {
  const lines: string[] = [];
  for (const paragraph of text.split(/\r?\n/)) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter((part) => part.length > 0)) {
      const candidate = line.length === 0 ? word : `${line} ${word}`;
      if (line.length > 0 && context.measureText(candidate).width > maxWidth) {
        lines.push(line);
        line = word;
      } else {
        line = candidate;
      }
    }
    lines.push(line);
  }
  return lines;
}

export interface DrawOptions {
  /** Decoded frame for a media layer, or undefined when not decoded yet. */
  readonly frameFor: (layer: MediaLayer) => DrawableFrame | undefined;
  /** Canvas backing-store scale: 1, 0.5, or 0.25. */
  readonly scale: number;
  /** Shown on placeholders for unavailable media. */
  readonly unavailableLabel?: (layer: MediaLayer) => string;
}

export interface DrawResult {
  /** Visible, available media layers drawn without a decoded frame. */
  readonly missingFrames: number;
  /** Layers drawn as unavailable-media placeholders. */
  readonly placeholders: number;
}

function drawMedia(
  context: Canvas2DLike,
  layer: MediaLayer,
  canvas: { width: number; height: number },
  options: DrawOptions,
): "drawn" | "missing-frame" | "placeholder" {
  if (!layer.available) {
    const placement = placeLayer(canvas.width, canvas.height, canvas, layer.transform);
    if (placement === null) return "placeholder";
    context.save();
    context.translate(placement.centerX, placement.centerY);
    context.rotate(placement.rotationRad);
    context.fillStyle = "#3c3c3c";
    context.fillRect(
      -placement.width / 2,
      -placement.height / 2,
      placement.width,
      placement.height,
    );
    context.fillStyle = "#ffb4a9";
    context.font = "bold 40px sans-serif";
    context.textAlign = "center";
    context.textBaseline = "middle";
    context.fillText(options.unavailableLabel?.(layer) ?? "Media unavailable", 0, 0);
    context.restore();
    return "placeholder";
  }
  const frame = options.frameFor(layer);
  if (frame === undefined) return "missing-frame";
  const placement = placeLayer(frame.width, frame.height, canvas, layer.transform);
  if (placement === null) return "drawn";
  context.save();
  context.translate(placement.centerX, placement.centerY);
  context.rotate(placement.rotationRad);
  try {
    context.drawImage(
      frame.image,
      placement.sx,
      placement.sy,
      placement.sw,
      placement.sh,
      -placement.width / 2,
      -placement.height / 2,
      placement.width,
      placement.height,
    );
  } catch {
    // A frame released by the cache (a closed ImageBitmap or VideoFrame) cannot be drawn.
    return "missing-frame";
  } finally {
    context.restore();
  }
  return "drawn";
}

function drawText(
  context: Canvas2DLike,
  layer: TextLayer,
  canvas: { width: number; height: number },
): void {
  const style = layer.style ?? DEFAULT_CAPTION_STYLE;
  const fontSize = style.fontSizePx;
  const lineHeight = Math.round(fontSize * 1.25);
  const padding = Math.round(fontSize * 0.3);
  context.save();
  context.font = `${layer.kind === "emphasis" ? "bold " : ""}${String(fontSize)}px ${style.fontFamily}`;
  context.textBaseline = "top";
  const lines = wrapText(context, layer.text, canvas.width * TEXT_MAX_WIDTH - padding * 2);
  const textWidth = Math.max(0, ...lines.map((line) => context.measureText(line).width));
  const boxWidth = textWidth + padding * 2;
  const boxHeight = lines.length * lineHeight + padding * 2;

  // Captions default to bottom center; other text to the center. Transforms move both.
  const t = layer.transform ?? IDENTITY_TRANSFORM;
  const defaultCenterY =
    layer.kind === "caption"
      ? canvas.height * (1 - CAPTION_BOTTOM_MARGIN) - boxHeight / 2
      : layer.kind === "emphasis"
        ? canvas.height * 0.15
        : canvas.height / 2;
  const centerX = canvas.width / 2 + t.x * canvas.width;
  const centerY = defaultCenterY + t.y * canvas.height;
  context.translate(centerX, centerY);
  context.rotate((t.rotationDeg * Math.PI) / 180);
  const left = -boxWidth / 2;
  const top = -boxHeight / 2;
  const background =
    style.backgroundColor ?? (layer.kind === "emphasis" ? "rgba(255, 213, 0, 0.9)" : null);
  if (background !== null) {
    context.fillStyle = background;
    context.fillRect(left, top, boxWidth, boxHeight);
  }
  context.fillStyle = layer.kind === "emphasis" && layer.style === null ? "#111111" : style.color;
  context.textAlign = style.align;
  const x = style.align === "left" ? left + padding : style.align === "right" ? -left - padding : 0;
  lines.forEach((line, index) => {
    context.fillText(line, x, top + padding + index * lineHeight);
  });
  context.restore();
}

/** Draws one composition. Black shows wherever no layer covers the canvas. */
export function drawComposition(
  context: Canvas2DLike,
  composition: PreviewComposition,
  options: DrawOptions,
): DrawResult {
  const { canvas } = composition;
  context.setTransform(options.scale, 0, 0, options.scale, 0, 0);
  context.fillStyle = "#000000";
  context.fillRect(0, 0, canvas.width, canvas.height);
  let missingFrames = 0;
  let placeholders = 0;
  for (const layer of composition.layers) {
    if (isMediaLayer(layer)) {
      const outcome = drawMedia(context, layer, canvas, options);
      if (outcome === "missing-frame") missingFrames += 1;
      if (outcome === "placeholder") placeholders += 1;
    } else {
      drawText(context, layer, canvas);
    }
  }
  return { missingFrames, placeholders };
}
