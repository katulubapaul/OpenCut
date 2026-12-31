import type {
  ClipAnimationV1,
  TextStyleV1,
  TimelineVariantV1,
  VisualTransform,
} from "@opencut/contracts";

import { SAFE_ZONES } from "./safe-zones.js";

/*
 * Title Presets (Requirement 8): ready-made Text Styles, positions, and animations. A
 * position is given inside the version's Safe Zone (0,0 its top-left, 1,1 its
 * bottom-right), so a preset stays clear of YouTube's player bar and TikTok's buttons.
 */

export interface TitlePreset {
  readonly id: string;
  readonly name: string;
  /** Changes to the base text style. */
  readonly style: Partial<TextStyleV1>;
  /** Centre of the text inside the Safe Zone. */
  readonly at: { readonly x: number; readonly y: number };
  readonly animation: ClipAnimationV1;
}

export const BASE_TEXT_STYLE: TextStyleV1 = Object.freeze({
  fontId: "inter",
  fontSizePx: 72,
  fontWeight: 700,
  italic: false,
  color: "#ffffff",
  opacity: 1,
  outline: null,
  shadow: { color: "rgba(0, 0, 0, 0.6)", offsetX: 0, offsetY: 4, blurPx: 12 },
  box: null,
  align: "center",
  lineHeight: 1.2,
  letterSpacingPx: 0,
  maxWidth: 0.9,
});

const animation = (
  enter: ClipAnimationV1["in"],
  exit: ClipAnimationV1["out"],
  emphasis: ClipAnimationV1["emphasis"] = null,
): ClipAnimationV1 => ({ in: enter, out: exit, emphasis, keyframes: [] });

export const TITLE_PRESETS: readonly TitlePreset[] = Object.freeze([
  {
    id: "big_title",
    name: "Big title",
    style: {
      fontId: "montserrat",
      fontWeight: 900,
      fontSizePx: 120,
      outline: { color: "#000000", widthPx: 4 },
    },
    at: { x: 0.5, y: 0.45 },
    animation: animation(
      { preset: "pop", durationUs: 500_000, easing: "back" },
      { preset: "fade", durationUs: 400_000, easing: "ease_in" },
    ),
  },
  {
    id: "lower_third",
    name: "Lower third",
    style: {
      fontWeight: 600,
      fontSizePx: 44,
      color: "#111111",
      shadow: null,
      box: { color: "#ffd84d", paddingPx: 18, radiusPx: 12 },
      align: "left",
      maxWidth: 0.5,
    },
    at: { x: 0.25, y: 0.9 },
    animation: animation(
      { preset: "slide_right", durationUs: 450_000, easing: "ease_out" },
      { preset: "slide_left", durationUs: 350_000, easing: "ease_in" },
    ),
  },
  {
    id: "subscribe",
    name: "Subscribe call to action",
    style: {
      fontWeight: 800,
      fontSizePx: 52,
      shadow: null,
      box: { color: "#e11d48", paddingPx: 20, radiusPx: 28 },
    },
    at: { x: 0.5, y: 0.82 },
    animation: animation(
      { preset: "bounce", durationUs: 700_000, easing: "bounce" },
      { preset: "zoom_out", durationUs: 300_000, easing: "ease_in" },
      { preset: "pulse", periodUs: 1_200_000, strength: 0.6 },
    ),
  },
  {
    id: "chapter_title",
    name: "Chapter title",
    style: { fontId: "bebas_neue", fontWeight: 400, fontSizePx: 110, letterSpacingPx: 6 },
    at: { x: 0.5, y: 0.5 },
    animation: animation(
      { preset: "letters_rise", durationUs: 800_000, easing: "linear" },
      { preset: "fade", durationUs: 400_000, easing: "ease_in" },
    ),
  },
  {
    id: "quote",
    name: "Quote",
    style: { fontId: "lora", fontWeight: 500, italic: true, fontSizePx: 64, maxWidth: 0.75 },
    at: { x: 0.5, y: 0.5 },
    animation: animation(
      { preset: "word_by_word", durationUs: 1_200_000, easing: "linear" },
      { preset: "fade", durationUs: 500_000, easing: "ease_in" },
    ),
  },
  {
    id: "keyword",
    name: "Highlighted keyword",
    style: {
      fontWeight: 800,
      fontSizePx: 80,
      color: "#111111",
      shadow: null,
      box: { color: "#a3e635", paddingPx: 14, radiusPx: 8 },
    },
    at: { x: 0.5, y: 0.35 },
    animation: animation(
      { preset: "pop", durationUs: 350_000, easing: "back" },
      { preset: "pop", durationUs: 250_000, easing: "ease_in" },
      { preset: "wiggle", periodUs: 900_000, strength: 0.5 },
    ),
  },
  {
    id: "end_card",
    name: "End card",
    style: { fontId: "montserrat", fontWeight: 800, fontSizePx: 72 },
    at: { x: 0.5, y: 0.3 },
    animation: animation(
      { preset: "slide_up", durationUs: 600_000, easing: "ease_out" },
      { preset: "fade", durationUs: 600_000, easing: "ease_in" },
    ),
  },
]);

export function titlePreset(id: string): TitlePreset | undefined {
  return TITLE_PRESETS.find((preset) => preset.id === id);
}

/**
 * A preset for one version: its style (with lines kept inside the Safe Zone's width),
 * its transform (a canvas-centre offset, as Clip transforms are), and its animation.
 */
export function placeTitlePreset(
  preset: TitlePreset,
  variant: Pick<TimelineVariantV1, "safeZonePreset" | "aspectRatio">,
): { textStyle: TextStyleV1; transform: VisualTransform; animation: ClipAnimationV1 } {
  const safe = SAFE_ZONES[variant.safeZonePreset].safe;
  const width = safe.right - safe.left;
  const style: TextStyleV1 = { ...BASE_TEXT_STYLE, ...preset.style };
  // Vertical, square, and portrait canvases are 1080 wide, narrower than 16:9's 1920:
  // shrink type so a line fits like it does in 16:9.
  const fontSizePx =
    variant.aspectRatio === "16:9" ? style.fontSizePx : Math.round(style.fontSizePx * 0.75);
  return {
    textStyle: { ...style, fontSizePx, maxWidth: Math.min(style.maxWidth, width) },
    transform: {
      x: safe.left + preset.at.x * width - 0.5,
      y: safe.top + preset.at.y * (safe.bottom - safe.top) - 0.5,
      scale: 1,
      rotationDeg: 0,
      cropTop: 0,
      cropRight: 0,
      cropBottom: 0,
      cropLeft: 0,
    },
    animation: structuredClone(preset.animation),
  };
}
