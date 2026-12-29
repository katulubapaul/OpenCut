/*
 * Bundled Fonts. The same files are used by the Preview (loaded by the browser from the
 * Local Service) and by export (registered with the Render Worker's canvas), so text
 * looks the same in both. All are licensed under the SIL Open Font License 1.1; each
 * licence is next to its font in `files/`.
 *
 * Fonts are registered under OpenCut's own family names, so a font with the same name
 * installed on the computer can never be used by mistake. Italics are a separate family
 * ("OpenCut Inter Italic"): the Render Worker's canvas picks the italic file for upright
 * text when both share a family name, so neither environment relies on font matching.
 */

export type FontCategory =
  "sans_serif" | "display" | "condensed" | "serif" | "handwriting" | "monospace";

export interface BundledFont {
  /** Stable id stored in Projects. */
  readonly id: string;
  readonly name: string;
  readonly category: FontCategory;
  /** CSS family name used in both environments. */
  readonly family: string;
  /** Family name of the italic file, or null. */
  readonly italicFamily: string | null;
  /** Font file in `files/`; variable where `weights` is a range. */
  readonly file: string;
  /** Italic file, or null when the font has no italic (italic is then not offered). */
  readonly italicFile: string | null;
  readonly licenceFile: string;
  /** Lowest and highest weight the file provides. */
  readonly weights: readonly [number, number];
}

const font = (
  id: string,
  name: string,
  category: FontCategory,
  base: string,
  italic: boolean,
  weights: readonly [number, number],
): BundledFont => ({
  id,
  name,
  category,
  family: `OpenCut ${name}`,
  italicFamily: italic ? `OpenCut ${name} Italic` : null,
  file: `${base}.ttf`,
  italicFile: italic ? `${base}-Italic.ttf` : null,
  licenceFile: `${base}-OFL.txt`,
  weights,
});

export const BUNDLED_FONTS: readonly BundledFont[] = Object.freeze([
  font("inter", "Inter", "sans_serif", "Inter", true, [100, 900]),
  font("montserrat", "Montserrat", "display", "Montserrat", true, [100, 900]),
  font("bebas_neue", "Bebas Neue", "condensed", "BebasNeue", false, [400, 400]),
  font("lora", "Lora", "serif", "Lora", true, [400, 700]),
  font("caveat", "Caveat", "handwriting", "Caveat", false, [400, 700]),
  font("jetbrains_mono", "JetBrains Mono", "monospace", "JetBrainsMono", true, [100, 800]),
]);

export const DEFAULT_FONT_ID = "inter";

const BY_ID = new Map(BUNDLED_FONTS.map((item) => [item.id, item]));

export function bundledFont(id: string): BundledFont | undefined {
  return BY_ID.get(id);
}

/** Every file a font family needs, for serving and registering. */
export function fontFiles(): string[] {
  return BUNDLED_FONTS.flatMap((item) =>
    item.italicFile === null ? [item.file] : [item.file, item.italicFile],
  );
}

/** The weight a font actually draws for a requested weight. */
export function clampWeight(fontItem: BundledFont, weight: number): number {
  return Math.min(fontItem.weights[1], Math.max(fontItem.weights[0], weight));
}

/** The CSS `font` shorthand for drawing with a Bundled Font on a canvas. */
export function canvasFont(
  fontItem: BundledFont,
  options: { readonly sizePx: number; readonly weight: number; readonly italic: boolean },
): string {
  const family =
    options.italic && fontItem.italicFamily !== null ? fontItem.italicFamily : fontItem.family;
  return `${String(clampWeight(fontItem, options.weight))} ${String(options.sizePx)}px "${family}"`;
}

/** Each font file with the family name it is registered under, in both environments. */
export function fontRegistrations(): {
  readonly file: string;
  readonly family: string;
  readonly weights: string;
}[] {
  return BUNDLED_FONTS.flatMap((item) => {
    const weights = `${String(item.weights[0])} ${String(item.weights[1])}`;
    const upright = { file: item.file, family: item.family, weights };
    return item.italicFile === null || item.italicFamily === null
      ? [upright]
      : [upright, { file: item.italicFile, family: item.italicFamily, weights }];
  });
}
