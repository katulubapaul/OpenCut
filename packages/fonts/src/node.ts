import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { BUNDLED_FONTS, bundledFont, fontFiles } from "./catalogue.js";
import { fontCoverage, missingCharacters, type CodePointRanges } from "./cmap.js";

/** Folder with the Bundled Font files (and their licences). */
export const FONT_FILES_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "../files");

export function fontFilePath(file: string): string | null {
  return fontFiles().includes(file) || BUNDLED_FONTS.some((item) => item.licenceFile === file)
    ? join(FONT_FILES_DIR, file)
    : null;
}

const coverage = new Map<string, CodePointRanges>();

/** Characters of `text` a Bundled Font cannot draw. Unknown fonts lack every character. */
export function missingInFont(fontId: string, text: string): string[] {
  const item = bundledFont(fontId);
  if (item === undefined) return missingCharacters(text, []);
  let ranges = coverage.get(item.file);
  if (ranges === undefined) {
    ranges = fontCoverage(readFileSync(join(FONT_FILES_DIR, item.file)));
    coverage.set(item.file, ranges);
  }
  return missingCharacters(text, ranges);
}
