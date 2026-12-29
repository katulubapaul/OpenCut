import type { ClipV1 } from "@opencut/contracts";
import { layoutText, type TextCanvasContext } from "@opencut/text-render";

import { textStyleOf } from "../text/text-styling.js";
import type { TextMeasure } from "./overlay-geometry.js";

/*
 * Measures Text Overlays for the Preview handles with the text renderer's own layout, on
 * an offscreen canvas with the Bundled Fonts. Where there is no canvas (tests), the size
 * is estimated from the font size and the number of characters.
 */

let context: TextCanvasContext | null | undefined;

function measuringContext(): TextCanvasContext | null {
  if (context !== undefined) return context;
  try {
    context =
      typeof OffscreenCanvas === "function"
        ? (new OffscreenCanvas(4, 4).getContext("2d") as unknown as TextCanvasContext | null)
        : null;
  } catch {
    context = null;
  }
  return context;
}

export const measureTextOverlay: TextMeasure = (clip: ClipV1, canvasWidth: number) => {
  const style = textStyleOf(clip);
  const text = clip.generatedContent?.type === "text" ? clip.generatedContent.text : "";
  if (style === null) return { width: 0, height: 0 };
  const target = measuringContext();
  if (target !== null) {
    if ("textRendering" in target) target.textRendering = "geometricPrecision";
    const layout = layoutText(target, text, style, canvasWidth);
    return { width: layout.width, height: layout.height };
  }
  const lines = text.split("\n");
  const longest = Math.max(1, ...lines.map((line) => [...line].length));
  return {
    width: Math.min(canvasWidth * style.maxWidth, longest * style.fontSizePx * 0.55),
    height: lines.length * style.fontSizePx * style.lineHeight,
  };
};
