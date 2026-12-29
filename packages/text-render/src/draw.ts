import { risingLetter, visibleUnits, type MotionState } from "@opencut/motion";

import {
  layoutText,
  type LaidOutGlyph,
  type TextCanvasContext,
  type TextLayout,
} from "./layout.js";
import type { TextStyle } from "./style.js";

/*
 * Draws a Text Overlay at one moment: its layout, placed by the motion state (position,
 * scale, rotation, opacity, blur, glow) and revealed as the motion state says. The same
 * function draws in the Preview and in the Render Worker.
 *
 * Layers, bottom to top: background box, shadow, outline, fill, glow.
 */

export interface TextOverlayFrame {
  readonly text: string;
  readonly style: TextStyle;
  readonly motion: MotionState;
  /** Size of the composition canvas the style's pixel sizes refer to. */
  readonly canvas: { readonly width: number; readonly height: number };
  /**
   * Device pixels per canvas unit, when the context is scaled (a lower Preview quality).
   * Shadows and blur filters are not scaled by the context's transform, so they are
   * scaled by this instead. Default 1.
   */
  readonly deviceScale?: number;
}

/** Characters (and their glyphs) drawn for a reveal, with a per-glyph rise. */
function visibleGlyphs(
  layout: TextLayout,
  motion: MotionState,
): { glyph: LaidOutGlyph; line: number; offsetEm: number; alpha: number }[] {
  const all = layout.lines.flatMap((line, lineIndex) =>
    line.glyphs.map((glyph) => ({ glyph, line: lineIndex, offsetEm: 0, alpha: 1 })),
  );
  const reveal = motion.reveal;
  switch (reveal.kind) {
    case "chars": {
      const count = visibleUnits(reveal.progress, layout.charCount);
      return all.filter((item) => item.glyph.index < count);
    }
    case "words": {
      const count = visibleUnits(reveal.progress, layout.wordCount);
      return all.filter((item) => item.glyph.word >= 0 && item.glyph.word < count);
    }
    case "rise":
      return all.map((item) => {
        const state = risingLetter(item.glyph.index, layout.charCount, reveal.progress);
        return { ...item, offsetEm: state.offsetEm, alpha: state.opacity };
      });
    case "none":
    case "wipe":
      return all;
  }
}

/** True when lines can be drawn whole (keeps the font's own spacing and shaping). */
function wholeLines(style: TextStyle, motion: MotionState): boolean {
  return (
    style.letterSpacingPx === 0 && (motion.reveal.kind === "none" || motion.reveal.kind === "wipe")
  );
}

export function drawTextOverlay(context: TextCanvasContext, frame: TextOverlayFrame): TextLayout {
  const { style, motion, canvas } = frame;
  const device = frame.deviceScale ?? 1;
  context.save();
  // Exact glyph positions, as the export's canvas uses: a browser otherwise rounds each
  // advance to a whole pixel, which moves letters by up to a pixel or two along a line.
  // Set before layout, so measuring and drawing agree.
  if ("textRendering" in context) context.textRendering = "geometricPrecision";
  const layout = layoutText(context, frame.text, style, canvas.width);
  const opacity = Math.min(1, Math.max(0, motion.opacity * style.opacity));
  if (opacity <= 0 || motion.scale <= 0 || layout.charCount === 0) {
    context.restore();
    return layout;
  }

  context.translate(
    canvas.width / 2 + motion.x * canvas.width,
    canvas.height / 2 + motion.y * canvas.height,
  );
  context.rotate((motion.rotationDeg * Math.PI) / 180);
  context.scale(motion.scale, motion.scale);
  context.globalAlpha = opacity;
  context.filter = motion.blurPx > 0 ? `blur(${String(motion.blurPx * device)}px)` : "none";
  context.font = layout.font;
  context.textBaseline = "alphabetic";
  context.textAlign = "left";
  context.lineJoin = "round";

  if (motion.reveal.kind === "wipe") {
    const padding = (style.box?.paddingPx ?? 0) + (style.outline?.widthPx ?? 0) + style.fontSizePx;
    const left = -layout.width / 2 - padding;
    const full = layout.width + 2 * padding;
    context.beginPath();
    context.rect(
      left,
      -layout.height / 2 - padding,
      full * motion.reveal.progress,
      layout.height + 2 * padding,
    );
    context.clip();
  }

  if (style.box !== null) {
    const { paddingPx, radiusPx, color } = style.box;
    context.fillStyle = color;
    context.beginPath();
    context.roundRect(
      -layout.width / 2 - paddingPx,
      -layout.height / 2 - paddingPx,
      layout.width + 2 * paddingPx,
      layout.height + 2 * paddingPx,
      radiusPx,
    );
    context.fill();
  }

  const glyphs = visibleGlyphs(layout, motion);
  const whole = wholeLines(style, motion);
  const paint = (mode: "fill" | "stroke") => {
    if (whole) {
      for (const line of layout.lines) {
        if (mode === "fill") context.fillText(line.text, line.x, line.baseline);
        else context.strokeText(line.text, line.x, line.baseline);
      }
      return;
    }
    for (const item of glyphs) {
      if (item.glyph.text.trim().length === 0) continue;
      const line = layout.lines[item.line];
      if (line === undefined) continue;
      context.globalAlpha = opacity * item.alpha;
      const y = line.baseline + item.offsetEm * style.fontSizePx;
      if (mode === "fill") context.fillText(item.glyph.text, item.glyph.x, y);
      else context.strokeText(item.glyph.text, item.glyph.x, y);
    }
    context.globalAlpha = opacity;
  };

  // Shadow: drawn once, under the outline and fill.
  if (style.shadow !== null) {
    context.save();
    context.shadowColor = style.shadow.color;
    context.shadowBlur = style.shadow.blurPx * device;
    context.shadowOffsetX = style.shadow.offsetX * motion.scale * device;
    context.shadowOffsetY = style.shadow.offsetY * motion.scale * device;
    context.fillStyle = style.color;
    paint("fill");
    context.restore();
  }
  if (style.outline !== null && style.outline.widthPx > 0) {
    context.strokeStyle = style.outline.color;
    // The stroke is centred on the outline of the letters; double it so the visible
    // part outside the fill is the chosen width.
    context.lineWidth = style.outline.widthPx * 2;
    paint("stroke");
  }
  context.fillStyle = style.color;
  paint("fill");

  if (motion.glow > 0) {
    context.save();
    context.shadowColor = style.color;
    context.shadowBlur = style.fontSizePx * 0.5 * motion.glow * device;
    context.shadowOffsetX = 0;
    context.shadowOffsetY = 0;
    context.globalAlpha = opacity * Math.min(1, motion.glow);
    paint("fill");
    context.restore();
  }
  context.restore();
  return layout;
}
