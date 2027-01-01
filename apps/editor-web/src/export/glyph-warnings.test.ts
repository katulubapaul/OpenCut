import { readFileSync } from "node:fs";
import { join } from "node:path";

import type { ClipV1, TimelineVariantV1 } from "@opencut/contracts";
import { fontCoverage, type CodePointRanges } from "@opencut/fonts";
import { FONT_FILES_DIR, missingInFont } from "@opencut/fonts/node";
import { ProjectBuilder } from "@opencut/test-fixtures";
import { DEFAULT_TEXT_STYLE } from "@opencut/text-render";
import { describe, expect, it } from "vitest";

import { characterList, fontFilesUsed, glyphWarnings } from "./glyph-warnings.js";

const coverageOf = (file: string) => fontCoverage(readFileSync(join(FONT_FILES_DIR, file)));

/** Text clips on a graphic Track: each [id, start, text, fontId, italic]. */
function variant(
  items: readonly [string, number, string, string | null, boolean][],
): TimelineVariantV1 {
  const builder = new ProjectBuilder("glyphs");
  builder.withTrack("graphic", { id: "g" });
  for (const [id, start, text, fontId, italic] of items) {
    builder.withClip("g", null, {
      id,
      timelineStartUs: start,
      timelineDurationUs: 1_000_000,
      generatedContent: {
        type: "text",
        text,
        style: {
          fontFamily: "sans-serif",
          fontSizePx: 40,
          color: "#fff",
          backgroundColor: null,
          align: "center",
        },
        ...(fontId === null ? {} : { textStyle: { ...DEFAULT_TEXT_STYLE, fontId, italic } }),
      },
    } as Partial<ClipV1>);
  }
  const snapshot = builder.build();
  const result = snapshot.variants[snapshot.activeVariantId];
  if (result === undefined) throw new Error("No variant");
  return result;
}

describe("glyph warnings", () => {
  const sample = variant([
    ["later", 2_000_000, "Привет → ★", "bebas_neue", false],
    ["fine", 0, "Café, naïve façade", "inter", false],
    ["plain", 0, "Привет", null, false],
    ["italic", 1_000_000, "Ωmega ★", "lora", true],
  ]);

  it("lists the font files the Text Overlays use, the italic file for italic text", () => {
    expect(fontFilesUsed(sample)).toEqual(["Inter.ttf", "Lora-Italic.ttf", "BebasNeue.ttf"]);
  });

  it("loads Inter for key caps and step badges, and JetBrains Mono for code", () => {
    const keys = variant([["title", 0, "Title", "lora", false]]);
    expect(fontFilesUsed(keys)).toEqual(["Lora.ttf"]);
    keys.tracks[0]!.clips.push({
      ...keys.tracks[0]!.clips[0]!,
      id: "shortcut",
      generatedContent: {
        type: "annotation",
        shape: "keys",
        x1: 0.3,
        y1: 0.7,
        x2: 0.7,
        y2: 0.8,
        color: "#f5f5f5",
        strokeWidthPx: 8,
        label: "Ctrl + C",
      },
    });
    expect(fontFilesUsed(keys)).toEqual(["Lora.ttf", "Inter.ttf"]);
    keys.tracks[0]!.clips.push({
      ...keys.tracks[0]!.clips[0]!,
      id: "snippet",
      generatedContent: {
        type: "annotation",
        shape: "code",
        x1: 0.1,
        y1: 0.2,
        x2: 0.9,
        y2: 0.8,
        color: "#ffd54f",
        strokeWidthPx: 8,
        label: "",
        code: {
          text: "x",
          language: "python",
          highlightLines: [],
          theme: "dark",
          lineNumbers: true,
        },
      },
    });
    expect(fontFilesUsed(keys)).toEqual(["Lora.ttf", "Inter.ttf", "JetBrainsMono.ttf"]);
  });

  it("names the characters each font file lacks, in Timeline order", () => {
    const coverage = new Map<string, CodePointRanges>(
      fontFilesUsed(sample).map((file) => [file, coverageOf(file)]),
    );
    expect(glyphWarnings(sample, coverage)).toEqual([
      {
        clipId: "italic",
        startUs: 1_000_000,
        text: "Ωmega ★",
        fontName: "Lora Italic",
        characters: ["★"],
      },
      {
        clipId: "later",
        startUs: 2_000_000,
        text: "Привет → ★",
        fontName: "Bebas Neue",
        characters: ["П", "р", "и", "в", "е", "т", "→", "★"],
      },
    ]);
    // The same answer as the Render Worker's check, which reads the files on disk.
    expect(missingInFont("bebas_neue", "Привет → ★")).toEqual(
      glyphWarnings(sample, coverage)[1]?.characters,
    );
  });

  it("gives no warning for fonts whose coverage is unknown", () => {
    expect(glyphWarnings(sample, new Map())).toEqual([]);
  });

  it("writes characters with their code points", () => {
    expect(characterList(["→"])).toBe("“→” (U+2192)");
    expect(characterList(["ж", "\u200b", "😀"])).toBe("“ж” (U+0436), U+200B and “😀” (U+1F600)");
  });
});
