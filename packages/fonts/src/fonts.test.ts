import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
  BUNDLED_FONTS,
  canvasFont,
  covers,
  fontCoverage,
  fontRegistrations,
  FontParseError,
  fontFiles,
  missingCharacters,
} from "./index.js";
import { FONT_FILES_DIR, fontFilePath, missingInFont } from "./node.js";

describe("Bundled Fonts", () => {
  it("ships every file with its licence, one font per category", () => {
    expect(new Set(BUNDLED_FONTS.map((item) => item.category)).size).toBe(6);
    for (const item of BUNDLED_FONTS) {
      for (const file of [item.file, item.italicFile, item.licenceFile]) {
        if (file === null) continue;
        expect(existsSync(join(FONT_FILES_DIR, file)), file).toBe(true);
      }
      expect(readFileSync(join(FONT_FILES_DIR, item.licenceFile), "utf8")).toContain(
        "SIL Open Font License, Version 1.1",
      );
    }
  });

  it("covers Latin, Latin Extended, and common accented characters", () => {
    const sample =
      "The quick brown fox jumps over the lazy dog 0123456789 éèêàçñöüßÆøåłŁőž €£¥ «»–—…“”‘’";
    for (const item of BUNDLED_FONTS) {
      const ranges = fontCoverage(readFileSync(join(FONT_FILES_DIR, item.file)));
      // Bebas Neue is capitals only by design; its lower case letters draw as capitals.
      const text = item.id === "bebas_neue" ? sample.toUpperCase() : sample;
      expect(missingCharacters(text, ranges), item.id).toEqual([]);
    }
  });

  it("names characters a font cannot draw", () => {
    expect(missingInFont("inter", "Hello 你好 👋")).toEqual(["你", "好", "👋"]);
    expect(missingInFont("inter", "Café")).toEqual([]);
    expect(missingInFont("nope", "ab")).toEqual(["a", "b"]);
  });

  it("serves only Bundled Font files and licences", () => {
    expect(fontFilePath("Inter.ttf")).toBe(join(FONT_FILES_DIR, "Inter.ttf"));
    expect(fontFilePath("Inter-OFL.txt")).not.toBeNull();
    for (const bad of ["../package.json", "Inter.ttf/../x", "missing.ttf", ""]) {
      expect(fontFilePath(bad), bad).toBeNull();
    }
    expect(fontFiles()).toHaveLength(10);
  });

  it("builds canvas fonts and registrations under OpenCut family names", () => {
    const inter = BUNDLED_FONTS[0];
    const bebas = BUNDLED_FONTS.find((item) => item.id === "bebas_neue");
    if (inter === undefined || bebas === undefined) throw new Error("Fonts missing");
    expect(canvasFont(inter, { sizePx: 64, weight: 800, italic: true })).toBe(
      '800 64px "OpenCut Inter Italic"',
    );
    // Weights are clamped to what the file has, and missing italics are not faked.
    expect(canvasFont(bebas, { sizePx: 40, weight: 900, italic: true })).toBe(
      '400 40px "OpenCut Bebas Neue"',
    );
    const registrations = fontRegistrations();
    expect(registrations).toHaveLength(10);
    expect(registrations).toContainEqual({
      file: "Inter-Italic.ttf",
      family: "OpenCut Inter Italic",
      weights: "100 900",
    });
  });
});

describe("character maps", () => {
  it("searches ranges", () => {
    const ranges = [
      [32, 126],
      [200, 210],
    ] as const;
    expect([
      covers(ranges, 65),
      covers(ranges, 150),
      covers(ranges, 210),
      covers(ranges, 211),
    ]).toEqual([true, false, true, false]);
  });

  it("refuses files that are not fonts", () => {
    expect(() => fontCoverage(new Uint8Array(4))).toThrow(FontParseError);
    expect(() => fontCoverage(new TextEncoder().encode("not a font file at all, really"))).toThrow(
      FontParseError,
    );
  });
});
