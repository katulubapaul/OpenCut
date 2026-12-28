import { CAPTION_BOTTOM_MARGIN, TEXT_MAX_WIDTH } from "@opencut/preview-engine";

import type { TextItem } from "./graph.js";

/*
 * Captions, titles, and emphasis are drawn by FFmpeg's libass filter from an ASS script,
 * because it wraps text, draws background boxes, and uses system fonts the same way on
 * every platform. Positions follow Preview's text drawing: captions sit with the bottom
 * of their box 8% above the bottom edge, titles at the center, emphasis at 15% height;
 * `x` and `y` of a transform move them by a share of the canvas, and rotation turns
 * them around their anchor. Text wraps at 90% of the canvas width.
 */

/** ASS colour `&HBBGGRR&` and alpha `&HAA&` (00 is opaque) from a CSS colour. */
export function assColour(css: string | null): { colour: string; alpha: string } | null {
  if (css === null) return null;
  const value = css.trim().toLowerCase();
  const named: Record<string, string> = {
    white: "#ffffff",
    black: "#000000",
    yellow: "#ffff00",
    red: "#ff0000",
    green: "#008000",
    blue: "#0000ff",
    transparent: "#00000000",
  };
  const hex = named[value] ?? value;
  let r = 255;
  let g = 255;
  let b = 255;
  let a = 1;
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/.exec(hex);
  const long = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})?$/.exec(hex);
  const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(
    hex,
  );
  if (short !== null) {
    [r, g, b] = [short[1], short[2], short[3]].map((digit) =>
      parseInt(`${digit ?? "f"}${digit ?? "f"}`, 16),
    ) as [number, number, number];
  } else if (long !== null) {
    [r, g, b] = [long[1], long[2], long[3]].map((pair) => parseInt(pair ?? "ff", 16)) as [
      number,
      number,
      number,
    ];
    a = long[4] === undefined ? 1 : parseInt(long[4], 16) / 255;
  } else if (rgb !== null) {
    [r, g, b] = [rgb[1], rgb[2], rgb[3]].map((part) => Math.min(255, Math.round(Number(part)))) as [
      number,
      number,
      number,
    ];
    a = rgb[4] === undefined ? 1 : Math.min(1, Math.max(0, Number(rgb[4])));
  }
  const two = (value: number) => Math.round(value).toString(16).toUpperCase().padStart(2, "0");
  return { colour: `&H${two(b)}${two(g)}${two(r)}&`, alpha: `&H${two(255 * (1 - a))}&` };
}

/** Text with ASS control characters made literal. */
export function assText(text: string): string {
  return text
    .replace(/\\/g, "\\\u2060")
    .replace(/{/g, "\\{")
    .replace(/}/g, "\\}")
    .replace(/\r?\n/g, "\\N");
}

/** ASS time `H:MM:SS.cc`. */
export function assTime(us: number): string {
  const centis = Math.round(us / 10_000);
  const hours = Math.floor(centis / 360_000);
  const minutes = Math.floor((centis % 360_000) / 6_000);
  const secs = Math.floor((centis % 6_000) / 100);
  const cs = centis % 100;
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${String(hours)}:${pad(minutes)}:${pad(secs)}.${pad(cs)}`;
}

function fontName(family: string): string {
  // ASS separates fields with commas; a CSS family list becomes its first entry.
  const first =
    family
      .split(",")[0]
      ?.trim()
      .replace(/^["']|["']$/g, "") ?? "";
  return first.length === 0 ? "sans-serif" : first.replace(/[{}\\]/g, "");
}

export function assScript(
  canvas: { readonly width: number; readonly height: number },
  items: readonly TextItem[],
): string {
  const { width, height } = canvas;
  const margin = Math.round((width * (1 - TEXT_MAX_WIDTH)) / 2);
  const lines = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${String(width)}`,
    `PlayResY: ${String(height)}`,
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Plain,sans-serif,48,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,2,${String(margin)},${String(margin)},0,1`,
    `Style: Box,sans-serif,48,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,3,0,0,2,${String(margin)},${String(margin)},0,1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ];
  items.forEach((item, index) => {
    const { style } = item;
    const t = item.transform;
    const padding = Math.round(style.fontSizePx * 0.3);
    const x = width / 2 + (t?.x ?? 0) * width;
    const offsetY = (t?.y ?? 0) * height;
    const [anchor, y] =
      item.kind === "caption"
        ? [2, height * (1 - CAPTION_BOTTOM_MARGIN) + offsetY - padding]
        : item.kind === "emphasis"
          ? [5, height * 0.15 + offsetY]
          : [5, height / 2 + offsetY];
    const text = assColour(style.color) ?? { colour: "&HFFFFFF&", alpha: "&H00&" };
    const box = assColour(style.backgroundColor);
    const tags = [
      `\\an${String(anchor)}`,
      `\\pos(${x.toFixed(1)},${y.toFixed(1)})`,
      `\\fn${fontName(style.fontFamily)}`,
      `\\fs${String(Math.round(style.fontSizePx))}`,
      `\\b${item.bold ? "1" : "0"}`,
      `\\1c${text.colour}\\1a${text.alpha}`,
      box === null
        ? "\\bord0\\shad0"
        : `\\3c${box.colour}\\3a${box.alpha}\\bord${String(padding)}\\shad0`,
      (t?.rotationDeg ?? 0) === 0 ? "" : `\\frz${String(-(t?.rotationDeg ?? 0))}`,
    ].join("");
    lines.push(
      `Dialogue: ${String(index)},${assTime(item.startUs)},${assTime(item.endUs)},${box === null ? "Plain" : "Box"},,0,0,0,,{${tags}}${assText(item.text)}`,
    );
  });
  return `${lines.join("\n")}\n`;
}
