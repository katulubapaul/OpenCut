/*
 * Green screen (chroma key): a video or picture's backdrop colour is made see-through,
 * so the Track below shows through, and the colour's glow on the person ("spill") is
 * taken out. The Preview (SVG filters on the canvas) and the export (FFmpeg) both work
 * out the same formulas from these numbers, on gamma-encoded RGB (0 to 1), after the
 * Clip's colour correction.
 *
 * For a key colour K, a pixel's "keyness" u is how far its colour leans towards K's hue,
 * measured from its own grey: u = (p - L(p)) · d / |d|², where d = K - L(K) and L is
 * Rec. 709 luma. K itself has u = 1, any grey 0, and the opposite hue is negative. This is
 * linear in the pixel, so a browser's colour matrix computes it exactly; the export looks
 * the result up in a 65×65×65 table (FFmpeg's lut3d) made from `applyChromaKey`:
 *
 * - alpha = clamp((hi - u) / (hi - lo)): opaque up to `lo`, see-through from `hi`, a soft
 *   edge between. `similarity` lowers `hi` (more of the backdrop's shades go); `softness`
 *   widens the edge.
 * - spill: the pixel is pulled towards its grey by `spill` × clamp(u / hi), so a green
 *   glow on hair and shoulders loses its green, and colours far from K are untouched.
 */

export interface ChromaKeySettings {
  /** The backdrop colour, #rrggbb. */
  readonly color: string;
  /** 0 to 100: how many shades around the colour are removed. */
  readonly similarity: number;
  /** 0 to 100: how soft the edge between kept and removed is. */
  readonly softness: number;
  /** 0 to 100: how much of the colour's glow is taken off what is kept. */
  readonly spill: number;
}

export const DEFAULT_CHROMA_KEY: ChromaKeySettings = Object.freeze({
  color: "#00b140",
  similarity: 50,
  softness: 20,
  spill: 50,
});

const LUMA = [0.2126, 0.7152, 0.0722] as const;

export function hexToRgb(color: string): [number, number, number] {
  const value = Number.parseInt(color.slice(1, 7), 16);
  return [((value >> 16) & 255) / 255, ((value >> 8) & 255) / 255, (value & 255) / 255];
}

/** How far a colour is from grey (0 for grey, about 0.8 for pure green). */
export function keyColorStrength(color: string): number {
  const k = hexToRgb(color);
  const l = LUMA[0] * k[0] + LUMA[1] * k[1] + LUMA[2] * k[2];
  return Math.hypot(k[0] - l, k[1] - l, k[2] - l);
}

/** A key colour must have a clear hue: greys and near-greys would remove people too. */
export const MIN_KEY_COLOR_STRENGTH = 0.15;

/** The linear pieces both renderers use. Each row is [r, g, b, constant]. */
export interface ChromaKeyCoefficients {
  /** alpha = clamp(row · [r, g, b, 1]). */
  readonly alpha: readonly [number, number, number, number];
  /** clamp(u / hi) = clamp(row · [r, g, b, 1]): how much spill a pixel has. */
  readonly spillWeight: readonly [number, number, number, number];
  /** 0 to 1. */
  readonly spill: number;
}

export function chromaKeyCoefficients(key: ChromaKeySettings): ChromaKeyCoefficients {
  const k = hexToRgb(key.color);
  const lk = LUMA[0] * k[0] + LUMA[1] * k[1] + LUMA[2] * k[2];
  const d = [k[0] - lk, k[1] - lk, k[2] - lk];
  const n2 = Math.max(1e-6, d[0]! ** 2 + d[1]! ** 2 + d[2]! ** 2);
  const sum = (d[0]! + d[1]! + d[2]!) / n2;
  // u = w · p, where w = d/|d|² - (Σd/|d|²) · LUMA.
  const w = [0, 1, 2].map((i) => d[i]! / n2 - sum * LUMA[i as 0 | 1 | 2]) as [
    number,
    number,
    number,
  ];
  const hi = 1 - 0.7 * (key.similarity / 100);
  const lo = hi - (0.08 + 0.55 * (key.softness / 100));
  const span = hi - lo;
  return {
    alpha: [-w[0] / span, -w[1] / span, -w[2] / span, hi / span],
    spillWeight: [w[0] / hi, w[1] / hi, w[2] / hi, 0],
    spill: key.spill / 100,
  };
}

const clamp = (value: number) => Math.min(1, Math.max(0, value));
const dot = (row: readonly number[], p: readonly number[]) =>
  row[0]! * p[0]! + row[1]! * p[1]! + row[2]! * p[2]! + row[3]!;

/** The keyed colour and alpha of one pixel, exactly as the formulas say (for tests). */
export function applyChromaKey(
  coefficients: ChromaKeyCoefficients,
  rgb: readonly [number, number, number],
): { rgb: [number, number, number]; alpha: number } {
  const alpha = clamp(dot(coefficients.alpha, rgb));
  const weight = coefficients.spill * clamp(dot(coefficients.spillWeight, rgb));
  const l = LUMA[0] * rgb[0] + LUMA[1] * rgb[1] + LUMA[2] * rgb[2];
  return {
    rgb: rgb.map((value) => clamp(value - weight * (value - l))) as [number, number, number],
    alpha,
  };
}

export const CHROMA_KEY_LUMA = LUMA;

/** Points per side of the export's lookup tables. */
export const CHROMA_KEY_LUT_SIZE = 65;

/**
 * The export's lookup tables in the .cube format FFmpeg's lut3d reads: the colour after
 * spill removal, and the alpha (as grey). Red changes fastest, as the format says.
 */
export function chromaKeyLuts(
  coefficients: ChromaKeyCoefficients,
  size: number = CHROMA_KEY_LUT_SIZE,
): { rgb: string; alpha: string } {
  const rgb: string[] = [`LUT_3D_SIZE ${String(size)}`];
  const alpha: string[] = [`LUT_3D_SIZE ${String(size)}`];
  const step = 1 / (size - 1);
  const f = (value: number) => value.toFixed(4);
  for (let b = 0; b < size; b += 1) {
    for (let g = 0; g < size; g += 1) {
      for (let r = 0; r < size; r += 1) {
        const keyed = applyChromaKey(coefficients, [r * step, g * step, b * step]);
        rgb.push(keyed.rgb.map(f).join(" "));
        const a = f(keyed.alpha);
        alpha.push(`${a} ${a} ${a}`);
      }
    }
  }
  return { rgb: `${rgb.join("\n")}\n`, alpha: `${alpha.join("\n")}\n` };
}
