import { bundledFont, DEFAULT_FONT_ID, type BundledFont } from "@opencut/fonts";

/** How a Text Overlay looks. Sizes are in pixels of the composition canvas. */
export interface TextStyle {
  readonly fontId: string;
  readonly fontSizePx: number;
  readonly fontWeight: number;
  readonly italic: boolean;
  readonly color: string;
  readonly opacity: number;
  readonly outline: { readonly color: string; readonly widthPx: number } | null;
  readonly shadow: {
    readonly color: string;
    readonly offsetX: number;
    readonly offsetY: number;
    readonly blurPx: number;
  } | null;
  readonly box: {
    readonly color: string;
    readonly paddingPx: number;
    readonly radiusPx: number;
  } | null;
  readonly align: "left" | "center" | "right";
  /** Line height as a multiple of the font size. */
  readonly lineHeight: number;
  readonly letterSpacingPx: number;
  /** Widest a line may be, as a fraction of the canvas width. */
  readonly maxWidth: number;
}

export const DEFAULT_TEXT_STYLE: TextStyle = Object.freeze({
  fontId: DEFAULT_FONT_ID,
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

/** The Bundled Font of a style, falling back to the default font. */
export function fontOf(style: TextStyle): BundledFont {
  const font = bundledFont(style.fontId) ?? bundledFont(DEFAULT_FONT_ID);
  if (font === undefined) throw new Error("The default font is missing.");
  return font;
}
