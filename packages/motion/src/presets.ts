import type { Easing } from "./easing.js";

/*
 * In, Out and Emphasis presets. An In or Out preset describes the overlay at "away"
 * amount `a`: 1 is fully away (the start of an In, the end of an Out) and 0 is at rest.
 * Out presets are the In presets played backwards, so every In has a matching Out.
 *
 * Offsets are fractions of the canvas width (x) and height (y), like Clip transforms.
 */

export const ENTRANCE_PRESETS = [
  "fade",
  "slide_up",
  "slide_down",
  "slide_left",
  "slide_right",
  "pop",
  "zoom_in",
  "zoom_out",
  "blur_in",
  "spin_in",
  "bounce",
  "drop",
  "wipe",
  "typewriter",
  "word_by_word",
  "letters_rise",
] as const;

export type EntrancePreset = (typeof ENTRANCE_PRESETS)[number];

export const EMPHASIS_PRESETS = ["pulse", "float", "wiggle", "shake", "glow", "blink"] as const;
export type EmphasisPreset = (typeof EMPHASIS_PRESETS)[number];

/** Which part of the text is shown, for presets that reveal it gradually. */
export type Reveal =
  | { readonly kind: "none" }
  | { readonly kind: "wipe" | "chars" | "words" | "rise"; readonly progress: number };

export interface MotionDelta {
  readonly dx: number;
  readonly dy: number;
  readonly scale: number;
  readonly rotationDeg: number;
  readonly opacity: number;
  readonly blurPx: number;
  readonly glow: number;
  readonly reveal: Reveal;
}

export const REST: MotionDelta = Object.freeze({
  dx: 0,
  dy: 0,
  scale: 1,
  rotationDeg: 0,
  opacity: 1,
  blurPx: 0,
  glow: 0,
  reveal: { kind: "none" } as const,
});

const SLIDE = 0.08;
const FALL = 0.15;

function fadeWith(a: number, change: Partial<MotionDelta>): MotionDelta {
  return { ...REST, opacity: clamp01(1 - a), ...change };
}

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

/**
 * The overlay at away amount `a` (may leave 0..1 when an easing overshoots). Negative
 * offsets are written `0 - …` so that `a = 0` gives +0, not -0.
 */
export function entranceDelta(preset: EntrancePreset, a: number): MotionDelta {
  switch (preset) {
    case "fade":
      return fadeWith(a, {});
    case "slide_up":
      return fadeWith(a, { dy: SLIDE * a });
    case "slide_down":
      return fadeWith(a, { dy: 0 - SLIDE * a });
    case "slide_left":
      return fadeWith(a, { dx: SLIDE * a });
    case "slide_right":
      return fadeWith(a, { dx: 0 - SLIDE * a });
    case "pop":
      return fadeWith(a, { scale: Math.max(0, 1 - a) });
    case "zoom_in":
      return fadeWith(a, { scale: Math.max(0, 1 - 0.5 * a) });
    case "zoom_out":
      return fadeWith(a, { scale: 1 + 0.5 * a });
    case "blur_in":
      return fadeWith(a, { blurPx: Math.max(0, 16 * a) });
    case "spin_in":
      return fadeWith(a, { rotationDeg: 0 - 180 * a, scale: Math.max(0, 1 - 0.6 * a) });
    case "bounce":
      // Stays visible while it bounces; only the very start is hidden.
      return { ...REST, dy: FALL * a, opacity: clamp01(1 - a ** 6) };
    case "drop":
      return fadeWith(a, { dy: 0 - FALL * a });
    case "wipe":
      return { ...REST, reveal: { kind: "wipe", progress: clamp01(1 - a) } };
    case "typewriter":
      return { ...REST, reveal: { kind: "chars", progress: clamp01(1 - a) } };
    case "word_by_word":
      return { ...REST, reveal: { kind: "words", progress: clamp01(1 - a) } };
    case "letters_rise":
      return { ...REST, reveal: { kind: "rise", progress: clamp01(1 - a) } };
  }
}

/** The easing each preset uses unless the Creator picks another. */
export const DEFAULT_ENTRANCE_EASING: Readonly<Record<EntrancePreset, Easing>> = {
  fade: "ease_out",
  slide_up: "ease_out",
  slide_down: "ease_out",
  slide_left: "ease_out",
  slide_right: "ease_out",
  pop: "back",
  zoom_in: "ease_out",
  zoom_out: "ease_out",
  blur_in: "ease_out",
  spin_in: "back",
  bounce: "bounce",
  drop: "ease_out",
  wipe: "ease_in_out",
  typewriter: "linear",
  word_by_word: "linear",
  letters_rise: "linear",
};

export const ENTRANCE_NAMES: Readonly<Record<EntrancePreset, string>> = {
  fade: "Fade",
  slide_up: "Slide up",
  slide_down: "Slide down",
  slide_left: "Slide left",
  slide_right: "Slide right",
  pop: "Pop",
  zoom_in: "Zoom in",
  zoom_out: "Zoom out",
  blur_in: "Blur",
  spin_in: "Spin",
  bounce: "Bounce",
  drop: "Drop",
  wipe: "Wipe reveal",
  typewriter: "Typewriter",
  word_by_word: "Word by word",
  letters_rise: "Letters rise",
};

export const EMPHASIS_NAMES: Readonly<Record<EmphasisPreset, string>> = {
  pulse: "Pulse",
  float: "Float",
  wiggle: "Wiggle",
  shake: "Shake",
  glow: "Glow",
  blink: "Blink",
};

/** Smooth, repeatable noise in -1..1 (no randomness), for shake. */
export function valueNoise(x: number, seed = 0): number {
  const hash = (n: number) => {
    const s = Math.sin(n * 127.1 + seed * 311.7) * 43_758.545_312_3;
    return (s - Math.floor(s)) * 2 - 1;
  };
  const i = Math.floor(x);
  const f = x - i;
  const u = f * f * (3 - 2 * f);
  return hash(i) * (1 - u) + hash(i + 1) * u;
}

/**
 * The Emphasis change at phase `phase` (in periods since it started), scaled by
 * `strength` 0..1 and by `envelope` 0..1, which fades it in and out at its edges.
 */
export function emphasisDelta(
  preset: EmphasisPreset,
  phase: number,
  strength: number,
  envelope: number,
): MotionDelta {
  const s = Math.min(1, Math.max(0, strength)) * envelope;
  const wave = Math.sin(2 * Math.PI * phase);
  switch (preset) {
    case "pulse":
      return { ...REST, scale: 1 + 0.08 * s * Math.sin(Math.PI * phase) ** 2 };
    case "float":
      return { ...REST, dy: -0.015 * s * wave };
    case "wiggle":
      return { ...REST, rotationDeg: 4 * s * wave };
    case "shake":
      return {
        ...REST,
        dx: 0.01 * s * valueNoise(phase * 8, 1),
        dy: 0.01 * s * valueNoise(phase * 8, 2),
      };
    case "glow":
      return { ...REST, glow: s * Math.sin(Math.PI * phase) ** 2 };
    case "blink":
      return { ...REST, opacity: phase - Math.floor(phase) < 0.5 ? 1 : 1 - 0.85 * s };
  }
}
