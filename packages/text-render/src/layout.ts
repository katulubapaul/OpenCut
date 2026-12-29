import { canvasFont } from "@opencut/fonts";

import { fontOf, type TextStyle } from "./style.js";

/*
 * Text layout: line breaking, alignment, and the position of every character. Layout
 * uses only `measureText`, so the browser and the Render Worker break lines the same way
 * for the same font files. Positions are relative to the block's centre.
 */

/** The canvas calls text rendering needs; browser and Node canvases both provide them. */
export interface TextCanvasContext {
  font: string;
  fillStyle: unknown;
  strokeStyle: unknown;
  lineWidth: number;
  lineJoin: string;
  globalAlpha: number;
  shadowColor: string;
  shadowBlur: number;
  shadowOffsetX: number;
  shadowOffsetY: number;
  filter: string;
  textBaseline: string;
  textAlign: string;
  /**
   * Browsers round glyph advances to whole pixels unless this is "geometricPrecision";
   * @napi-rs/canvas always uses exact advances. Optional for contexts without it.
   */
  textRendering?: string;
  measureText(text: string): { width: number };
  fillText(text: string, x: number, y: number): void;
  strokeText(text: string, x: number, y: number): void;
  fillRect(x: number, y: number, width: number, height: number): void;
  beginPath(): void;
  rect(x: number, y: number, width: number, height: number): void;
  roundRect(x: number, y: number, width: number, height: number, radii: number): void;
  fill(): void;
  clip(): void;
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  rotate(angle: number): void;
  scale(x: number, y: number): void;
}

export interface LaidOutGlyph {
  readonly text: string;
  /** Left edge, from the block's centre. */
  readonly x: number;
  readonly width: number;
  /** Index among the text's visible characters (spaces included, line breaks not). */
  readonly index: number;
  /** Index of the word it belongs to; spaces belong to no word (-1). */
  readonly word: number;
}

export interface LaidOutLine {
  readonly text: string;
  readonly width: number;
  /** Left edge and alphabetic baseline, from the block's centre. */
  readonly x: number;
  readonly baseline: number;
  readonly glyphs: readonly LaidOutGlyph[];
}

export interface TextLayout {
  readonly lines: readonly LaidOutLine[];
  readonly width: number;
  readonly height: number;
  readonly lineHeightPx: number;
  readonly charCount: number;
  readonly wordCount: number;
  /** The `font` value used for drawing. */
  readonly font: string;
}

function measure(context: TextCanvasContext, text: string, spacing: number): number {
  const characters = [...text];
  if (characters.length === 0) return 0;
  if (spacing === 0) return context.measureText(text).width;
  return context.measureText(text).width + spacing * (characters.length - 1);
}

/** Breaks one paragraph into lines no wider than `maxWidth`, at spaces where possible. */
function wrap(
  context: TextCanvasContext,
  paragraph: string,
  maxWidth: number,
  spacing: number,
): string[] {
  const words = paragraph.split(/(\s+)/u).filter((part) => part.length > 0);
  const lines: string[] = [];
  let line = "";
  // A word wider than a whole line is split between characters.
  const splitLong = () => {
    while (measure(context, line, spacing) > maxWidth && [...line].length > 1) {
      const characters = [...line];
      let fit = characters.length - 1;
      while (fit > 1 && measure(context, characters.slice(0, fit).join(""), spacing) > maxWidth) {
        fit -= 1;
      }
      lines.push(characters.slice(0, fit).join(""));
      line = characters.slice(fit).join("");
    }
  };
  for (const word of words) {
    const candidate = line + word;
    if (line.trim().length === 0 || measure(context, candidate.trimEnd(), spacing) <= maxWidth) {
      line = line.trim().length === 0 ? word.trimStart() : candidate;
    } else {
      lines.push(line.trimEnd());
      line = /^\s+$/u.test(word) ? "" : word;
    }
    splitLong();
  }
  lines.push(line.trimEnd());
  return lines;
}

export function layoutText(
  context: TextCanvasContext,
  text: string,
  style: TextStyle,
  canvasWidth: number,
): TextLayout {
  const font = canvasFont(fontOf(style), {
    sizePx: style.fontSizePx,
    weight: style.fontWeight,
    italic: style.italic,
  });
  context.font = font;
  const spacing = style.letterSpacingPx;
  const maxWidth = Math.max(style.fontSizePx, style.maxWidth * canvasWidth);
  const texts = text
    .split(/\r?\n/u)
    .flatMap((paragraph) => wrap(context, paragraph, maxWidth, spacing));
  const lineHeightPx = style.fontSizePx * style.lineHeight;
  const widths = texts.map((line) => measure(context, line, spacing));
  const width = Math.max(0, ...widths);
  const height = lineHeightPx * texts.length;
  // Baselines put the cap height near the middle of each line box.
  const ascentShare = 0.78;

  let index = 0;
  let word = -1;
  const lines = texts.map((lineText, lineIndex) => {
    const lineWidth = widths[lineIndex] ?? 0;
    const x =
      style.align === "left"
        ? -width / 2
        : style.align === "right"
          ? width / 2 - lineWidth
          : -lineWidth / 2;
    const top = -height / 2 + lineIndex * lineHeightPx;
    const baseline = top + (lineHeightPx - style.fontSizePx) / 2 + style.fontSizePx * ascentShare;
    const glyphs: LaidOutGlyph[] = [];
    let cursor = x;
    // Words do not continue across lines.
    let inWord = false;
    for (const character of lineText) {
      const space = /\s/u.test(character);
      if (!space && !inWord) word += 1;
      inWord = !space;
      // Advance by the width of the text up to and including this character, so that
      // kerning between letters is kept.
      const before = glyphs.map((glyph) => glyph.text).join("");
      const advance =
        measure(context, before + character, spacing) - measure(context, before, spacing);
      const glyphWidth = context.measureText(character).width;
      glyphs.push({
        text: character,
        x: cursor,
        width: glyphWidth,
        index,
        word: space ? -1 : word,
      });
      cursor += advance;
      index += 1;
    }
    return { text: lineText, width: lineWidth, x, baseline, glyphs };
  });
  return { lines, width, height, lineHeightPx, charCount: index, wordCount: word + 1, font };
}
