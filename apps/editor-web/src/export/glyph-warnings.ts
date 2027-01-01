import type { TimelineVariantV1 } from "@opencut/contracts";
import {
  bundledFont,
  DEFAULT_FONT_ID,
  missingCharacters,
  type CodePointRanges,
} from "@opencut/fonts";

/*
 * Characters a Text Overlay's font cannot draw (Requirement 9.5). The Preview and the
 * export would both fall back to another font for them, so the Creator is warned before
 * exporting, with the characters named.
 */

export interface GlyphWarning {
  readonly clipId: string;
  readonly startUs: number;
  readonly text: string;
  readonly fontName: string;
  readonly characters: readonly string[];
}

/** The font file a Text Style draws with: the italic file when italic and available. */
function fontFileOf(fontId: string, italic: boolean): { file: string; name: string } | null {
  const font = bundledFont(fontId) ?? bundledFont(DEFAULT_FONT_ID);
  if (font === undefined) return null;
  return {
    file: italic && font.italicFile !== null ? font.italicFile : font.file,
    name: italic && font.italicFile !== null ? `${font.name} Italic` : font.name,
  };
}

/** Text Overlays of a version with the font file each uses, in Timeline order. */
function textOverlays(variant: TimelineVariantV1) {
  return variant.tracks
    .flatMap((track) => track.clips)
    .flatMap((clip) => {
      const content = clip.generatedContent;
      if (content?.type !== "text" || content.textStyle === undefined) return [];
      const font = fontFileOf(content.textStyle.fontId, content.textStyle.italic);
      return font === null ? [] : [{ clip, text: content.text, font }];
    })
    .sort(
      (a, b) =>
        a.clip.timelineStartUs - b.clip.timelineStartUs || a.clip.id.localeCompare(b.clip.id),
    );
}

/**
 * The font files a version's Text Overlays use, Inter when it has step badges or key
 * caps, and JetBrains Mono when it has code callouts, which are drawn in them.
 */
export function fontFilesUsed(variant: TimelineVariantV1): string[] {
  const files = textOverlays(variant).map((item) => item.font.file);
  const annotationText = variant.tracks.some((track) =>
    track.clips.some(
      (clip) =>
        clip.generatedContent?.type === "annotation" &&
        (clip.generatedContent.shape === "step" || clip.generatedContent.shape === "keys"),
    ),
  );
  const inter = bundledFont(DEFAULT_FONT_ID)?.file;
  if (annotationText && inter !== undefined) files.push(inter);
  const code = variant.tracks.some((track) =>
    track.clips.some(
      (clip) =>
        clip.generatedContent?.type === "annotation" && clip.generatedContent.shape === "code",
    ),
  );
  const mono = bundledFont("jetbrains_mono")?.file;
  if (code && mono !== undefined) files.push(mono);
  return [...new Set(files)];
}

/**
 * Warnings for a version, given the coverage of each font file. Files with unknown
 * coverage (not loaded) give no warning rather than a false one.
 */
export function glyphWarnings(
  variant: TimelineVariantV1,
  coverage: ReadonlyMap<string, CodePointRanges>,
): GlyphWarning[] {
  return textOverlays(variant).flatMap(({ clip, text, font }) => {
    const ranges = coverage.get(font.file);
    if (ranges === undefined) return [];
    const characters = missingCharacters(text, ranges);
    return characters.length === 0
      ? []
      : [{ clipId: clip.id, startUs: clip.timelineStartUs, text, fontName: font.name, characters }];
  });
}

/** "ā", "ж", and "😀" for a list of characters, with code points for invisible ones. */
export function characterList(characters: readonly string[]): string {
  const named = characters.map((character) => {
    const code = character.codePointAt(0) ?? 0;
    const hex = `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
    return /\p{L}|\p{N}|\p{P}|\p{S}/u.test(character) ? `“${character}” (${hex})` : hex;
  });
  if (named.length <= 1) return named.join("");
  return `${named.slice(0, -1).join(", ")} and ${named.at(-1) ?? ""}`;
}
