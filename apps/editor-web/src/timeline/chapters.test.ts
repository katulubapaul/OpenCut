import { describe, expect, it } from "vitest";

import { chaptersOf, shortFileName } from "./chapters.js";

const S = 1_000_000;
const marker = (atUs: number, label: string) => ({
  id: label || String(atUs),
  atUs,
  label,
  color: "blue" as const,
});

describe("chapters as shorts", () => {
  it("makes a chapter from each marker to the next, the last to the end", () => {
    expect(
      chaptersOf(
        [
          marker(0, "Intro"),
          marker(40 * S, ""),
          marker(90 * S, "Quarters"),
          marker(200 * S, "After"),
        ],
        120 * S,
      ),
    ).toEqual([
      { index: 0, title: "Intro", startUs: 0, endUs: 40 * S },
      { index: 1, title: "Chapter 2", startUs: 40 * S, endUs: 90 * S },
      { index: 2, title: "Quarters", startUs: 90 * S, endUs: 120 * S },
    ]);
  });

  it("makes no chapter of a marker less than a second before the next", () => {
    expect(
      chaptersOf(
        [marker(0, "Intro"), marker(8 * S, "Twice"), marker(8_500_000, "Halves")],
        20 * S,
      ).map((chapter) => [chapter.title, chapter.startUs, chapter.endUs]),
    ).toEqual([
      ["Intro", 0, 8_500_000],
      ["Halves", 8_500_000, 20 * S],
    ]);
  });

  it("names each short after the project and chapter, as a file may be named", () => {
    const chapter = { index: 1, title: 'Halves: what "1/2" means?', startUs: 0, endUs: S };
    expect(shortFileName("Fractions", chapter)).toBe("Fractions - 02 Halves what 1 2 means");
    expect(shortFileName("...", { ...chapter, title: "" })).toBe("- 02");
    expect(shortFileName("x".repeat(200), chapter)).toHaveLength(116);
  });
});
