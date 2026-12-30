import type { ColorAdjustmentsV1 } from "./timeline.js";

/*
 * Colour correction as one affine colour matrix, shared by the Preview (an SVG
 * feColorMatrix) and export (FFmpeg's colorchannelmixer), so both produce the same colours.
 * It works on the gamma-encoded RGB values (0 to 1), as both do, and the result is clamped
 * to 0..1 once, at the end.
 *
 * - Saturation mixes each pixel with its grey (Rec. 709 luma): 0 grey, 1 unchanged, 2 double.
 * - Contrast scales around mid-grey: 0 flat grey, 1 unchanged, 2 double.
 * - Temperature scales red up and blue down (warmer), or the other way (cooler), by up to 15%.
 * - Brightness adds up to ±0.25 to every channel.
 */

export const NO_COLOR_ADJUSTMENTS: ColorAdjustmentsV1 = Object.freeze({
  brightness: 0,
  contrast: 0,
  saturation: 0,
  temperature: 0,
});

/** True when the adjustments change nothing. */
export function isNeutralColor(color: ColorAdjustmentsV1 | undefined): boolean {
  return (
    color === undefined ||
    (color.brightness === 0 &&
      color.contrast === 0 &&
      color.saturation === 0 &&
      color.temperature === 0)
  );
}

/** Rows of [r, g, b, offset] for red, green, and blue: out = row · [r, g, b, 1]. */
export type ColorMatrix = readonly [
  readonly [number, number, number, number],
  readonly [number, number, number, number],
  readonly [number, number, number, number],
];

const LUMA = [0.2126, 0.7152, 0.0722] as const;

export function colorMatrix(color: ColorAdjustmentsV1): ColorMatrix {
  const s = 1 + color.saturation / 100;
  const c = 1 + color.contrast / 100;
  const t = color.temperature / 100;
  const channelScale = [1 + 0.15 * t, 1, 1 - 0.15 * t] as const;
  const offset = (color.brightness / 100) * 0.25 + 0.5 * (1 - c);
  const row = (channel: 0 | 1 | 2): [number, number, number, number] => {
    // Saturation, then contrast, then temperature; brightness and contrast's shift last.
    const mix = [0, 1, 2].map(
      (input) => (input === channel ? s : 0) + (1 - s) * LUMA[input as 0 | 1 | 2],
    );
    const scale = c * channelScale[channel];
    return [mix[0]! * scale, mix[1]! * scale, mix[2]! * scale, offset * channelScale[channel]];
  };
  return [row(0), row(1), row(2)];
}

/** Applies the matrix to one gamma-encoded colour (0..1 each), as the Preview and export do. */
export function applyColorMatrix(
  matrix: ColorMatrix,
  rgb: readonly [number, number, number],
): [number, number, number] {
  return matrix.map((row) =>
    Math.min(1, Math.max(0, row[0] * rgb[0] + row[1] * rgb[1] + row[2] * rgb[2] + row[3])),
  ) as [number, number, number];
}
