import {
  answerLetter,
  chromaKeyCoefficients,
  type ChromaKeyCoefficients,
  CODE_THEME_COLORS,
  codeLines,
  colorMatrix,
  keyCaps,
  tokenizeCode,
  type ColorMatrix,
} from "@opencut/contracts";
import type { MotionState } from "@opencut/motion";
import { drawTextOverlay, type TextCanvasContext } from "@opencut/text-render";

import type { CaptionStyle, VisualTransform } from "./contract-types.js";
import {
  isMediaLayer,
  type BlurLayer,
  type ZoomLayer,
  type AnnotationLayer,
  type MediaLayer,
  type PreviewComposition,
  type TextLayer,
  type TransitionLayer,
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
  /** Used for Transitions and overlays; optional so simple test contexts need not provide them. */
  globalAlpha?: number;
  clearRect?(x: number, y: number, width: number, height: number): void;
  filter?: string;
  shadowColor?: string;
  shadowBlur?: number;
  beginPath?(): void;
  rect?(x: number, y: number, width: number, height: number): void;
  clip?(): void;
  ellipse?(
    x: number,
    y: number,
    radiusX: number,
    radiusY: number,
    rotation: number,
    startAngle: number,
    endAngle: number,
  ): void;
  /** For annotations; optional so simple test contexts need not provide them. */
  strokeStyle?: unknown;
  lineWidth?: number;
  lineCap?: string;
  lineJoin?: string;
  moveTo?(x: number, y: number): void;
  lineTo?(x: number, y: number): void;
  closePath?(): void;
  arc?(x: number, y: number, radius: number, startAngle: number, endAngle: number): void;
  roundRect?(x: number, y: number, width: number, height: number, radius: number): void;
  stroke?(): void;
  fill?(fillRule?: "nonzero" | "evenodd"): void;
  /** The canvas drawn on; a blur reads it back. */
  readonly canvas?: unknown;
}

/** True when `context` can run the text renderer (a real canvas context). */
function isTextCanvas(context: Canvas2DLike): context is Canvas2DLike & TextCanvasContext {
  const candidate = context as Partial<TextCanvasContext>;
  return (
    typeof candidate.strokeText === "function" &&
    typeof candidate.roundRect === "function" &&
    typeof candidate.scale === "function"
  );
}

/** The transform an overlay is drawn with at a moment: its motion's position, scale, rotation. */
export function motionTransform(
  transform: VisualTransform | null,
  motion: MotionState,
): VisualTransform {
  return {
    ...(transform ?? IDENTITY_TRANSFORM),
    x: motion.x,
    y: motion.y,
    scale: motion.scale,
    rotationDeg: motion.rotationDeg,
  };
}

/**
 * How visible an image overlay is under its motion: opacity, and for the text reveals
 * (typewriter, word by word, letters rise), which have no letters to reveal in a picture,
 * a fade with the reveal's progress.
 */
export function imageOverlayAlpha(motion: MotionState): number {
  const reveal =
    motion.reveal.kind === "chars" ||
    motion.reveal.kind === "words" ||
    motion.reveal.kind === "rise"
      ? motion.reveal.progress
      : 1;
  return Math.min(1, Math.max(0, motion.opacity * reveal));
}

/**
 * Draws Transitions. `surface` lends an offscreen 2D canvas for each side (slot 0 is the
 * outgoing picture, slot 1 the incoming one), at the backing-store size. `blend` runs an
 * xfade transition on them and returns what to draw, or null when it cannot (then the
 * compositor draws a dissolve, so the Preview stays usable).
 */
export interface TransitionDrawing {
  surface(slot: 0 | 1, width: number, height: number): { context: Canvas2DLike; image: unknown };
  blend(input: {
    readonly xfade: string;
    /** FFmpeg's progress: 1 at the start of the Transition, 0 at its end. */
    readonly ffmpegProgress: number;
    readonly from: unknown;
    readonly to: unknown;
    readonly width: number;
    readonly height: number;
    readonly alpha: boolean;
  }): unknown;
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
  /** Transition blending; without it, Transitions are drawn as dissolves. */
  readonly transitions?: TransitionDrawing;
  /**
   * A canvas filter that applies a colour matrix (an SVG feColorMatrix in browsers), or
   * null when it cannot. Without it, colour correction is not shown.
   */
  readonly colorFilter?: (matrix: ColorMatrix) => string | null;
  /**
   * A canvas `filter` value that applies green screen (see chroma-key.ts), or null when
   * the environment has none; the backdrop is then drawn.
   */
  readonly keyFilter?: (coefficients: ChromaKeyCoefficients) => string | null;
  /** What is under the layers: black (the default), or transparent (export overlays). */
  readonly background?: "black" | "transparent";
}

export interface DrawResult {
  /** Visible, available media layers drawn without a decoded frame. */
  readonly missingFrames: number;
  /** Layers drawn as unavailable-media placeholders. */
  readonly placeholders: number;
  /** Transitions drawn as dissolves because their xfade transition could not run. */
  readonly simplifiedTransitions: number;
}

function drawMedia(
  context: Canvas2DLike,
  layer: MediaLayer,
  canvas: { width: number; height: number },
  options: DrawOptions,
): "drawn" | "missing-frame" | "placeholder" {
  const motion = layer.motion;
  if (motion !== null && (motion.scale <= 0 || imageOverlayAlpha(motion) <= 0)) return "drawn";
  const transform = motion === null ? layer.transform : motionTransform(layer.transform, motion);
  if (!layer.available) {
    const placement = placeLayer(canvas.width, canvas.height, canvas, transform);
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
  const placement = placeLayer(frame.width, frame.height, canvas, transform);
  if (placement === null) return "drawn";
  context.save();
  context.translate(placement.centerX, placement.centerY);
  context.rotate(placement.rotationRad);
  if (motion !== null) applyImageMotion(context, motion, placement, options.scale);
  const colorFilter =
    layer.color === null ? null : (options.colorFilter?.(colorMatrix(layer.color)) ?? null);
  if (colorFilter !== null && context.filter !== undefined) {
    // After a motion blur, if any: canvas filters apply in order.
    context.filter = context.filter === "none" ? colorFilter : `${context.filter} ${colorFilter}`;
  }
  // Green screen after colour correction, as the export does.
  const keyFilter =
    layer.chromaKey === null
      ? null
      : (options.keyFilter?.(chromaKeyCoefficients(layer.chromaKey)) ?? null);
  if (keyFilter !== null && context.filter !== undefined) {
    context.filter = context.filter === "none" ? keyFilter : `${context.filter} ${keyFilter}`;
  }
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

/**
 * Opacity, blur, glow, and wipe reveal of an image overlay, on a context already moved to
 * the overlay's centre. Blur and glow sizes are in canvas units, so they are multiplied by
 * the Preview's scale (shadows and filters ignore the context's transform).
 */
function applyImageMotion(
  context: Canvas2DLike,
  motion: MotionState,
  placement: { width: number; height: number },
  scale: number,
): void {
  context.globalAlpha = (context.globalAlpha ?? 1) * imageOverlayAlpha(motion);
  if (motion.blurPx > 0 && context.filter !== undefined) {
    context.filter = `blur(${String(motion.blurPx * scale)}px)`;
  }
  if (motion.glow > 0 && context.shadowColor !== undefined) {
    context.shadowColor = "rgba(255, 255, 255, 0.9)";
    context.shadowBlur = Math.min(placement.width, placement.height) * 0.15 * motion.glow * scale;
  }
  if (motion.reveal.kind === "wipe" && context.clip !== undefined) {
    context.beginPath?.();
    context.rect?.(
      -placement.width / 2,
      -placement.height / 2,
      placement.width * motion.reveal.progress,
      placement.height,
    );
    context.clip();
  }
}

/**
 * Blurs what is already drawn inside the layer's region, as the export's gblur does: a
 * Gaussian blur with the same strength (standard deviation), clipped to the rectangle or
 * oval. Only the region and the reach of the blur around it are read back.
 */
function drawBlur(
  context: Canvas2DLike,
  layer: BlurLayer,
  canvas: { width: number; height: number },
  options: DrawOptions,
): void {
  if (context.canvas === undefined || context.filter === undefined || context.clip === undefined) {
    return;
  }
  const scale = options.scale;
  const deviceWidth = canvas.width * scale;
  const deviceHeight = canvas.height * scale;
  const x0 = Math.max(0, layer.region.x * deviceWidth);
  const y0 = Math.max(0, layer.region.y * deviceHeight);
  const x1 = Math.min(deviceWidth, (layer.region.x + layer.region.width) * deviceWidth);
  const y1 = Math.min(deviceHeight, (layer.region.y + layer.region.height) * deviceHeight);
  if (x1 - x0 < 1 || y1 - y0 < 1) return;
  const sigma = layer.strengthPx * scale;
  const reach = Math.ceil(sigma * 3);
  const sx = Math.max(0, Math.floor(x0 - reach));
  const sy = Math.max(0, Math.floor(y0 - reach));
  const sw = Math.min(deviceWidth, Math.ceil(x1 + reach)) - sx;
  const sh = Math.min(deviceHeight, Math.ceil(y1 + reach)) - sy;
  context.save();
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.beginPath?.();
  if (layer.shape === "ellipse" && context.ellipse !== undefined) {
    context.ellipse((x0 + x1) / 2, (y0 + y1) / 2, (x1 - x0) / 2, (y1 - y0) / 2, 0, 0, Math.PI * 2);
  } else {
    context.rect?.(x0, y0, x1 - x0, y1 - y0);
  }
  context.clip();
  context.filter = `blur(${sigma.toFixed(2)}px)`;
  context.drawImage(context.canvas, sx, sy, sw, sh, sx, sy, sw, sh);
  context.restore();
}

/**
 * Enlarges the part of what is already drawn that the layer's view shows, to fill the
 * canvas, as the export's crop and scale do.
 */
function drawZoom(
  context: Canvas2DLike,
  layer: ZoomLayer,
  canvas: { width: number; height: number },
  options: DrawOptions,
): void {
  if (context.canvas === undefined) return;
  const width = canvas.width * options.scale;
  const height = canvas.height * options.scale;
  const { view } = layer;
  if (view.width >= 0.9999 && view.height >= 0.9999) return;
  context.save();
  context.setTransform(1, 0, 0, 1, 0, 0);
  context.drawImage(
    context.canvas,
    view.x * width,
    view.y * height,
    view.width * width,
    view.height * height,
    0,
    0,
    width,
    height,
  );
  context.restore();
}

/**
 * The font of step badges and key caps: the bundled Inter, which the Preview loads and the
 * export registers under this name, so both draw the same letters.
 */
export const ANNOTATION_FONT_FAMILY = '"OpenCut Inter", Inter, sans-serif';

/** Whether text on this #rrggbb colour should be dark (the colour is light). */
function isLight(color: string): boolean {
  const value = Number.parseInt(color.slice(1), 16);
  if (!Number.isFinite(value)) return false;
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return 0.299 * r + 0.587 * g + 0.114 * b > 160;
}

function roundedRect(
  context: Canvas2DLike,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  context.beginPath?.();
  if (context.roundRect !== undefined) context.roundRect(x, y, width, height, radius);
  else context.rect?.(x, y, width, height);
}

/**
 * Key caps for a shortcut, centred in the rectangle between the points, whose height sets
 * their size: each key on a cap of the annotation's colour, joined by "+" signs, on a
 * dark see-through bar so they read on any picture. They pop in as `progress` goes to 1.
 */
function drawKeys(
  context: Canvas2DLike,
  layer: AnnotationLayer,
  box: { left: number; top: number; width: number; height: number },
  baseAlpha: number,
): void {
  const keys = keyCaps(layer.annotation.label);
  if (keys.length === 0) return;
  const size = Math.max(12, box.height) * (0.85 + 0.15 * layer.progress);
  const pad = size * 0.14;
  const capHeight = size - pad * 2;
  const depth = capHeight * 0.07;
  const fontSize = Math.round(capHeight * 0.46);
  context.font = `600 ${String(fontSize)}px ${ANNOTATION_FONT_FAMILY}`;
  const capWidths = keys.map((key) =>
    Math.max(capHeight, context.measureText(key).width + capHeight * 0.6),
  );
  const plusWidth = context.measureText("+").width + capHeight * 0.36;
  const total =
    pad * 2 + capWidths.reduce((sum, width) => sum + width, 0) + plusWidth * (keys.length - 1);
  const centreX = box.left + box.width / 2;
  const centreY = box.top + box.height / 2;
  let x = centreX - total / 2;
  const top = centreY - size / 2;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillStyle = "#000000";
  context.globalAlpha = baseAlpha * 0.55;
  roundedRect(context, x, top, total, size, size * 0.22);
  context.fill?.();
  x += pad;
  const capTop = top + pad;
  const dark = isLight(layer.annotation.color);
  for (const [index, key] of keys.entries()) {
    const width = capWidths[index] ?? capHeight;
    // The cap's side, a little darker, shows below its face.
    context.fillStyle = "#000000";
    context.globalAlpha = baseAlpha * 0.5;
    roundedRect(context, x, capTop + depth, width, capHeight - depth, capHeight * 0.18);
    context.fill?.();
    context.fillStyle = layer.annotation.color;
    context.globalAlpha = baseAlpha;
    roundedRect(context, x, capTop, width, capHeight - depth, capHeight * 0.18);
    context.fill?.();
    context.fillStyle = dark ? "#111111" : "#ffffff";
    context.fillText(key, x + width / 2, capTop + (capHeight - depth) / 2 + fontSize * 0.04);
    x += width;
    if (index < keys.length - 1) {
      context.fillStyle = "#ffffff";
      context.fillText("+", x + plusWidth / 2, centreY);
      x += plusWidth;
    }
  }
}

/**
 * A click: a dot where the pointer was, and a ring that spreads out from it and fades as
 * `progress` goes to 1, inside the rectangle between the points.
 */
function drawClick(
  context: Canvas2DLike,
  layer: AnnotationLayer,
  box: { left: number; top: number; width: number; height: number },
  baseAlpha: number,
): void {
  const radius = Math.max(8, Math.min(box.width, box.height) / 2);
  const cx = box.left + box.width / 2;
  const cy = box.top + box.height / 2;
  const p = layer.progress;
  if (p < 1) {
    context.beginPath?.();
    context.arc?.(cx, cy, radius * (0.25 + 0.75 * p), 0, Math.PI * 2);
    context.globalAlpha = baseAlpha * (1 - p);
    context.stroke?.();
  }
  context.beginPath?.();
  context.arc?.(cx, cy, radius * 0.2, 0, Math.PI * 2);
  context.globalAlpha = baseAlpha * 0.9;
  context.fill?.();
  context.strokeStyle = "#ffffff";
  context.lineWidth = Math.max(2, radius * 0.04);
  context.globalAlpha = baseAlpha;
  context.stroke?.();
}

/** The font of code callouts: the bundled JetBrains Mono, as for key caps and Inter. */
export const CODE_FONT_FAMILY = '"OpenCut JetBrains Mono", "JetBrains Mono", monospace';

/** Lines are 1.5 times the font size apart; the panel's padding is 0.9 times it. */
const CODE_LINE_HEIGHT = 1.5;
const CODE_PADDING = 0.9;
/** The largest font a code callout uses, in pixels of the canvas, however big its panel. */
export const MAX_CODE_FONT_PX = 44;

/** The font size that fits a callout's lines (and line numbers) in a panel. */
export function codeFontSize(
  context: Pick<Canvas2DLike, "measureText" | "font">,
  lines: readonly string[],
  lineNumbers: boolean,
  box: { width: number; height: number },
): number {
  const rows = Math.max(1, lines.length);
  const columns =
    Math.max(1, ...lines.map((line) => [...line].length)) +
    (lineNumbers ? String(rows).length + 2 : 0);
  context.font = `400 100px ${CODE_FONT_FAMILY}`;
  // A monospace font: every character is as wide as "M".
  const advance = Math.max(0.3, context.measureText("M").width / 100 || 0.6);
  const byHeight = box.height / (rows * CODE_LINE_HEIGHT + 2 * CODE_PADDING);
  const byWidth = box.width / (columns * advance + 2 * CODE_PADDING);
  return Math.max(4, Math.min(MAX_CODE_FONT_PX, byHeight, byWidth));
}

/**
 * A code callout: the code on a rounded panel at the top of the rectangle between the
 * points (as tall as the code, up to the rectangle), in a monospace font sized to fit, coloured by the tokenizer. Highlighted lines get a band of
 * the annotation's colour with a bar at its left, and the other lines are dimmed.
 */
function drawCode(
  context: Canvas2DLike,
  layer: AnnotationLayer,
  box: { left: number; top: number; width: number; height: number },
  baseAlpha: number,
): void {
  const code = layer.annotation.code;
  if (code === undefined || box.width < 4 || box.height < 4) return;
  const colors = CODE_THEME_COLORS[code.theme];
  const lines = codeLines(code.text);
  const tokens = tokenizeCode(code.text, code.language);
  const size = codeFontSize(context, lines, code.lineNumbers, box);
  const pad = size * CODE_PADDING;
  const lineHeight = size * CODE_LINE_HEIGHT;
  const highlighted = new Set(code.highlightLines);
  const dim = highlighted.size > 0;

  // The panel is as tall as its code, up to the frame: a short snippet in a big frame does
  // not leave an empty panel below it.
  const panelHeight = Math.min(box.height, lines.length * lineHeight + 2 * pad);
  context.globalAlpha = baseAlpha;
  context.fillStyle = colors.background;
  roundedRect(context, box.left, box.top, box.width, panelHeight, Math.min(18, size * 0.6));
  context.fill?.();

  context.font = `400 ${size.toFixed(2)}px ${CODE_FONT_FAMILY}`;
  const digits = String(Math.max(1, lines.length)).length;
  const gutter = code.lineNumbers ? context.measureText("0".repeat(digits + 2)).width : 0;
  const textLeft = box.left + pad + gutter;
  const space = context.measureText(" ").width;
  context.textBaseline = "middle";
  lines.forEach((_, index) => {
    const number = index + 1;
    const centreY = box.top + pad + lineHeight * index + lineHeight / 2;
    const on = highlighted.has(number);
    if (on) {
      context.fillStyle = layer.annotation.color;
      context.globalAlpha = baseAlpha * 0.22;
      context.beginPath?.();
      context.rect?.(box.left, centreY - lineHeight / 2, box.width, lineHeight);
      context.fill?.();
      context.globalAlpha = baseAlpha;
      context.beginPath?.();
      context.rect?.(box.left, centreY - lineHeight / 2, Math.max(3, size * 0.15), lineHeight);
      context.fill?.();
    }
    const alpha = baseAlpha * (dim && !on ? 0.45 : 1);
    if (code.lineNumbers) {
      context.globalAlpha = alpha;
      context.fillStyle = colors.lineNumber;
      context.textAlign = "right";
      context.fillText(String(number), box.left + pad + gutter - size, centreY);
    }
    context.textAlign = "left";
    context.globalAlpha = alpha;
    let x = textLeft;
    // One character at a time: JetBrains Mono joins "->", "!=" and "<!--" into single
    // symbols (ligatures), which a learner copying the code would not find on the keyboard.
    for (const token of tokens[index] ?? []) {
      context.fillStyle = colors.tokens[token.kind];
      for (const character of token.text) {
        if (character !== " ") context.fillText(character, x, centreY);
        x += character === " " ? space : context.measureText(character).width;
      }
    }
  });
}

/** Wrapped lines of `text`, at most `max` (the last cut with …). */
function wrapLines(
  context: Pick<Canvas2DLike, "measureText">,
  text: string,
  width: number,
  max: number,
): string[] {
  const lines = wrapText(context, text, width).filter((line) => line !== "");
  if (lines.length <= max) return lines;
  const kept = lines.slice(0, max);
  kept[max - 1] = `${kept[max - 1] ?? ""}…`;
  return kept;
}

/** The labels cards show above their title. */
const CARD_LABELS = { pause: "PAUSE AND TRY", quiz: "QUIZ", list: "" } as const;
const CARD_BACKGROUND = "#151a2d";

/**
 * A lesson card (see cards.ts) filling the rectangle between the points: a dark panel,
 * a label in the annotation's colour, the title, then the task with a countdown ring
 * (pause), the answers in boxes with the right one lit near the end (quiz), or points
 * with bullets (list). Sizes follow the panel's height, so a smaller card looks the same.
 */
function drawCard(
  context: Canvas2DLike,
  layer: AnnotationLayer,
  box: { left: number; top: number; width: number; height: number },
  baseAlpha: number,
): void {
  const card = layer.annotation.card;
  if (card === undefined || box.width < 20 || box.height < 20) return;
  const state = layer.cardState ?? { secondsLeft: null, remaining: 1, revealed: false };
  const accent = layer.annotation.color;
  const u = Math.min(box.width / 1920, box.height / 1080);
  const pad = 110 * u;
  const inner = box.width - 2 * pad;
  const font = (weight: number, size: number) =>
    `${String(weight)} ${(size * u).toFixed(2)}px ${ANNOTATION_FONT_FAMILY}`;
  context.globalAlpha = baseAlpha;
  context.fillStyle = CARD_BACKGROUND;
  roundedRect(
    context,
    box.left,
    box.top,
    box.width,
    box.height,
    box.width >= 1900 * u ? 0 : 28 * u,
  );
  context.fill?.();
  context.textAlign = "left";
  context.textBaseline = "middle";
  let y = box.top + pad;
  const label = CARD_LABELS[card.kind];
  if (label !== "") {
    context.font = font(700, 30);
    const labelWidth = context.measureText(label).width + 44 * u;
    context.fillStyle = accent;
    roundedRect(context, box.left + pad, y, labelWidth, 54 * u, 27 * u);
    context.fill?.();
    context.fillStyle = isLight(accent) ? "#111111" : "#ffffff";
    context.fillText(label, box.left + pad + 22 * u, y + 28 * u);
    y += 54 * u + 46 * u;
  }
  context.font = font(700, 76);
  context.fillStyle = "#ffffff";
  // Room for the countdown at the right of a pause card's title.
  const titleWidth = card.kind === "pause" ? inner - 260 * u : inner;
  for (const line of wrapLines(context, card.title, titleWidth, 2)) {
    context.fillText(line, box.left + pad, y + 44 * u);
    y += 96 * u;
  }
  y += 34 * u;
  const bottom = box.top + box.height - pad;
  if (card.kind === "quiz") {
    const rows = Math.max(1, card.items.length);
    const gap = 22 * u;
    const rowHeight = Math.min(112 * u, (bottom - y - gap * (rows - 1)) / rows);
    context.font = font(500, Math.min(44, rowHeight / u / 2.2));
    card.items.forEach((item, index) => {
      const top = y + index * (rowHeight + gap);
      const right = state.revealed && index === card.answer;
      const dim = state.revealed && !right;
      context.globalAlpha = baseAlpha * (dim ? 0.4 : 1);
      context.fillStyle = right ? accent : "#262d47";
      roundedRect(context, box.left + pad, top, inner, rowHeight, 18 * u);
      context.fill?.();
      const circle = rowHeight * 0.32;
      const cx = box.left + pad + 28 * u + circle;
      const cy = top + rowHeight / 2;
      context.beginPath?.();
      context.arc?.(cx, cy, circle, 0, Math.PI * 2);
      context.fillStyle = right ? CARD_BACKGROUND : accent;
      context.fill?.();
      context.fillStyle = right ? accent : isLight(accent) ? "#111111" : "#ffffff";
      context.textAlign = "center";
      context.fillText(answerLetter(index), cx, cy + 2 * u);
      context.textAlign = "left";
      context.fillStyle = right && isLight(accent) ? "#111111" : "#ffffff";
      const textLeft = cx + circle + 26 * u;
      const [text] = wrapLines(context, item, box.left + pad + inner - textLeft - 90 * u, 1);
      context.fillText(text ?? "", textLeft, cy + 2 * u);
      if (right) {
        // A tick at the right end of the right answer.
        const tx = box.left + pad + inner - 60 * u;
        context.strokeStyle = isLight(accent) ? "#111111" : "#ffffff";
        context.lineWidth = 8 * u;
        context.lineCap = "round";
        context.lineJoin = "round";
        context.beginPath?.();
        context.moveTo?.(tx - 22 * u, cy);
        context.lineTo?.(tx - 6 * u, cy + 16 * u);
        context.lineTo?.(tx + 22 * u, cy - 16 * u);
        context.stroke?.();
      }
    });
    context.globalAlpha = baseAlpha;
    return;
  }
  context.font = font(400, 46);
  const lineHeight = 66 * u;
  for (const item of card.items) {
    if (y + lineHeight > bottom) break;
    const left = box.left + pad + (card.kind === "list" ? 56 * u : 0);
    const lines = wrapLines(context, item, box.left + pad + inner - left, 3);
    if (card.kind === "list") {
      context.beginPath?.();
      context.arc?.(box.left + pad + 14 * u, y + lineHeight / 2, 12 * u, 0, Math.PI * 2);
      context.fillStyle = accent;
      context.fill?.();
    }
    context.fillStyle = "#e6e8f2";
    for (const line of lines) {
      if (y + lineHeight > bottom) break;
      context.fillText(line, left, y + lineHeight / 2);
      y += lineHeight;
    }
    y += 18 * u;
  }
  if (card.kind === "pause" && state.secondsLeft !== null) {
    const radius = 92 * u;
    const cx = box.left + box.width - pad - radius;
    const cy = box.top + pad + radius;
    context.lineWidth = 16 * u;
    context.lineCap = "round";
    context.strokeStyle = "#2c3350";
    context.beginPath?.();
    context.arc?.(cx, cy, radius, 0, Math.PI * 2);
    context.stroke?.();
    if (state.remaining > 0) {
      context.strokeStyle = accent;
      context.beginPath?.();
      context.arc?.(cx, cy, radius, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * state.remaining);
      context.stroke?.();
    }
    context.fillStyle = "#ffffff";
    context.font = font(700, 76);
    context.textAlign = "center";
    context.fillText(String(state.secondsLeft), cx, cy + 4 * u);
  }
}

/**
 * Draws an annotation in canvas units (the context is already scaled): an arrow from the
 * first point to the second, drawn up to `progress`; a rounded box, an oval, a highlighter
 * mark, a spotlight (everything outside an oval dimmed), a numbered badge, the key caps of
 * a shortcut, a click ripple, a code callout, or a lesson card in the rectangle between
 * the points. Sizes are in pixels of the Timeline's canvas, so the
 * export draws them the same at any resolution.
 */
export function drawAnnotation(
  context: Canvas2DLike,
  layer: AnnotationLayer,
  canvas: { width: number; height: number },
): void {
  const { annotation: a } = layer;
  if (layer.opacity <= 0 || context.beginPath === undefined) return;
  const W = canvas.width;
  const H = canvas.height;
  const x1 = a.x1 * W;
  const y1 = a.y1 * H;
  const x2 = a.x2 * W;
  const y2 = a.y2 * H;
  const left = Math.min(x1, x2);
  const top = Math.min(y1, y2);
  const width = Math.abs(x2 - x1);
  const height = Math.abs(y2 - y1);
  const previousAlpha = context.globalAlpha ?? 1;
  context.save();
  context.globalAlpha = previousAlpha * layer.opacity;
  context.strokeStyle = a.color;
  context.fillStyle = a.color;
  context.lineWidth = a.strokeWidthPx;
  context.lineCap = "round";
  context.lineJoin = "round";
  context.beginPath();
  switch (a.shape) {
    case "arrow": {
      const tipX = x1 + (x2 - x1) * layer.progress;
      const tipY = y1 + (y2 - y1) * layer.progress;
      const length = Math.hypot(tipX - x1, tipY - y1);
      if (length < 1) break;
      const angle = Math.atan2(tipY - y1, tipX - x1);
      const head = Math.min(length, Math.max(18, a.strokeWidthPx * 3.5));
      // The shaft stops where the head starts, so its round end does not show past the tip.
      const shaft = length - head * 0.6;
      context.moveTo?.(x1, y1);
      context.lineTo?.(x1 + Math.cos(angle) * shaft, y1 + Math.sin(angle) * shaft);
      context.stroke?.();
      context.beginPath();
      const spread = Math.PI / 7;
      context.moveTo?.(tipX, tipY);
      context.lineTo?.(
        tipX - Math.cos(angle - spread) * head,
        tipY - Math.sin(angle - spread) * head,
      );
      context.lineTo?.(
        tipX - Math.cos(angle + spread) * head,
        tipY - Math.sin(angle + spread) * head,
      );
      context.closePath?.();
      context.fill?.();
      break;
    }
    case "box":
      if (context.roundRect !== undefined) {
        context.roundRect(
          left,
          top,
          width,
          height,
          Math.min(a.strokeWidthPx * 1.5, width / 2, height / 2),
        );
      } else {
        context.rect?.(left, top, width, height);
      }
      context.stroke?.();
      break;
    case "circle":
      context.ellipse?.(
        left + width / 2,
        top + height / 2,
        width / 2,
        height / 2,
        0,
        0,
        Math.PI * 2,
      );
      context.stroke?.();
      break;
    case "highlight":
      // Like a highlighter pen: see-through, so text below stays readable. (Plain
      // transparency, not a blend mode: the export draws each annotation on its own
      // transparent layer, where a blend would have nothing to act on.)
      context.globalAlpha = previousAlpha * layer.opacity * 0.4;
      if (context.roundRect !== undefined) {
        context.roundRect(left, top, width, height, Math.min(8, height / 4));
      } else {
        context.rect?.(left, top, width, height);
      }
      context.fill?.();
      break;
    case "spotlight":
      context.fillStyle = "#000000";
      context.globalAlpha = previousAlpha * layer.opacity * 0.6;
      context.rect?.(0, 0, W, H);
      context.ellipse?.(
        left + width / 2,
        top + height / 2,
        width / 2,
        height / 2,
        0,
        0,
        Math.PI * 2,
      );
      context.fill?.("evenodd");
      break;
    case "step": {
      const radius = Math.max(12, Math.min(width, height) / 2);
      const cx = left + width / 2;
      const cy = top + height / 2;
      context.arc?.(cx, cy, radius, 0, Math.PI * 2);
      context.fill?.();
      context.fillStyle = "#ffffff";
      context.font = `700 ${String(Math.round(radius * 1.1))}px ${ANNOTATION_FONT_FAMILY}`;
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(a.label, cx, cy + radius * 0.05);
      break;
    }
    case "keys":
      drawKeys(context, layer, { left, top, width, height }, previousAlpha * layer.opacity);
      break;
    case "click":
      drawClick(context, layer, { left, top, width, height }, previousAlpha * layer.opacity);
      break;
    case "code":
      drawCode(context, layer, { left, top, width, height }, previousAlpha * layer.opacity);
      break;
    case "card":
      drawCard(context, layer, { left, top, width, height }, previousAlpha * layer.opacity);
      break;
  }
  context.restore();
  context.globalAlpha = previousAlpha;
}

/** Draws one layer (not a Transition) onto a context already scaled to the canvas. */
function drawSingle(
  context: Canvas2DLike,
  layer: MediaLayer | TextLayer | AnnotationLayer,
  canvas: { width: number; height: number },
  options: DrawOptions,
): "drawn" | "missing-frame" | "placeholder" {
  if (layer.kind === "annotation") {
    drawAnnotation(context, layer, canvas);
    return "drawn";
  }
  if (isMediaLayer(layer)) return drawMedia(context, layer, canvas, options);
  if (layer.textStyle !== null && layer.motion !== null && isTextCanvas(context)) {
    drawTextOverlay(context, {
      text: layer.text,
      style: layer.textStyle,
      motion: layer.motion,
      canvas,
      deviceScale: options.scale,
    });
    return "drawn";
  }
  drawText(context, layer, canvas);
  return "drawn";
}

/**
 * Draws a Transition: each side onto its own surface (over black on the bottom Track,
 * transparent above), blends them with the xfade transition, and draws the result.
 */
function drawTransition(
  context: Canvas2DLike,
  layer: TransitionLayer,
  canvas: { width: number; height: number },
  options: DrawOptions,
): { missing: number; placeholders: number; simplified: boolean } {
  let missing = 0;
  let placeholders = 0;
  const width = Math.max(1, Math.round(canvas.width * options.scale));
  const height = Math.max(1, Math.round(canvas.height * options.scale));
  const paint = (slot: 0 | 1, side: MediaLayer | TextLayer | AnnotationLayer | null) => {
    const surface = options.transitions?.surface(slot, width, height);
    if (surface === undefined) return null;
    const target = surface.context;
    target.setTransform(1, 0, 0, 1, 0, 0);
    if (layer.background === "black") {
      target.fillStyle = "#000000";
      target.fillRect(0, 0, width, height);
    } else {
      target.clearRect?.(0, 0, width, height);
    }
    target.setTransform(options.scale, 0, 0, options.scale, 0, 0);
    if (side !== null) {
      const outcome = drawSingle(target, side, canvas, options);
      if (outcome === "missing-frame") missing += 1;
      if (outcome === "placeholder") placeholders += 1;
    }
    return surface.image;
  };

  const from = paint(0, layer.from);
  const to = paint(1, layer.to);
  const blended =
    from === null || to === null
      ? null
      : options.transitions?.blend({
          xfade: layer.xfade,
          ffmpegProgress: 1 - layer.progress,
          from,
          to,
          width,
          height,
          alpha: layer.background === "transparent",
        });
  if (blended !== null && blended !== undefined) {
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.drawImage(blended, 0, 0, width, height, 0, 0, width, height);
    context.setTransform(options.scale, 0, 0, options.scale, 0, 0);
    return { missing, placeholders, simplified: false };
  }

  // Dissolve: the outgoing picture, then the incoming one over it, more opaque with time.
  missing = 0;
  placeholders = 0;
  const count = (outcome: "drawn" | "missing-frame" | "placeholder") => {
    if (outcome === "missing-frame") missing += 1;
    if (outcome === "placeholder") placeholders += 1;
  };
  const previousAlpha = context.globalAlpha ?? 1;
  if (layer.from !== null) {
    // Fading out to transparent: the picture itself fades.
    if (layer.to === null && layer.background === "transparent") {
      context.globalAlpha = previousAlpha * (1 - layer.progress);
    }
    count(drawSingle(context, layer.from, canvas, options));
    context.globalAlpha = previousAlpha;
  }
  if (layer.to !== null) {
    context.globalAlpha = previousAlpha * layer.progress;
    count(drawSingle(context, layer.to, canvas, options));
  } else if (layer.background === "black") {
    context.globalAlpha = previousAlpha * layer.progress;
    context.fillStyle = "#000000";
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  context.globalAlpha = previousAlpha;
  // A plain fade is a dissolve already, so only other kinds are simplified.
  return { missing, placeholders, simplified: layer.xfade !== "fade" };
}

/** Draws one composition. Black shows wherever no layer covers the canvas. */
export function drawComposition(
  context: Canvas2DLike,
  composition: PreviewComposition,
  options: DrawOptions,
): DrawResult {
  const { canvas } = composition;
  context.setTransform(options.scale, 0, 0, options.scale, 0, 0);
  if (options.background === "transparent") {
    context.clearRect?.(0, 0, canvas.width, canvas.height);
  } else {
    context.fillStyle = "#000000";
    context.fillRect(0, 0, canvas.width, canvas.height);
  }
  let missingFrames = 0;
  let placeholders = 0;
  let simplifiedTransitions = 0;
  for (const layer of composition.layers) {
    if (layer.kind === "transition") {
      const result = drawTransition(context, layer, canvas, options);
      missingFrames += result.missing;
      placeholders += result.placeholders;
      if (result.simplified) simplifiedTransitions += 1;
      continue;
    }
    if (layer.kind === "blur") {
      drawBlur(context, layer, canvas, options);
      continue;
    }
    if (layer.kind === "zoom") {
      drawZoom(context, layer, canvas, options);
      continue;
    }
    if (layer.kind === "annotation") {
      drawAnnotation(context, layer, canvas);
      continue;
    }
    const outcome = drawSingle(context, layer, canvas, options);
    if (outcome === "missing-frame") missingFrames += 1;
    if (outcome === "placeholder") placeholders += 1;
  }
  return { missingFrames, placeholders, simplifiedTransitions };
}
