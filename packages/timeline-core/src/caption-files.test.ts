import type { TrackV1 } from "@opencut/contracts";
import { describe, expect, it } from "vitest";

import {
  captionClipsFromCues,
  captionCuesOfTrack,
  formatSrt,
  formatVtt,
  parseCaptionFile,
} from "./caption-files.js";

const STYLE = {
  fontFamily: "sans-serif",
  fontSizePx: 48,
  color: "#ffffff",
  backgroundColor: "#000000",
  align: "center" as const,
};

const caption = (id: string, start: number, length: number, text: string) => ({
  id,
  assetId: null,
  timelineStartUs: start,
  timelineDurationUs: length,
  sourceStartUs: 0,
  sourceDurationUs: length,
  transform: null,
  gain: null,
  generatedContent: { type: "caption" as const, text, style: STYLE },
});

const track: TrackV1 = {
  id: "c",
  kind: "caption",
  order: 2,
  rippleEnabled: true,
  clips: [
    caption("b", 3_723_456_000, 2_000_000, "Halves & quarters\n\n<b>bold</b>"),
    caption("a", 500_000, 1_250_000, "Today we learn fractions."),
    caption("empty", 2_000_000, 500_000, "  "),
  ],
};

describe("caption files", () => {
  it("writes a caption track as SubRip", () => {
    expect(formatSrt(captionCuesOfTrack(track))).toBe(
      [
        "1",
        "00:00:00,500 --> 00:00:01,750",
        "Today we learn fractions.",
        "",
        "2",
        "01:02:03,456 --> 01:02:05,456",
        "Halves & quarters",
        "<b>bold</b>",
        "",
      ].join("\n"),
    );
  });

  it("writes WebVTT, escaping markup characters", () => {
    expect(formatVtt(captionCuesOfTrack(track))).toBe(
      [
        "WEBVTT",
        "",
        "00:00:00.500 --> 00:00:01.750",
        "Today we learn fractions.",
        "",
        "01:02:03.456 --> 01:02:05.456",
        "Halves &amp; quarters",
        "&lt;b>bold&lt;/b>",
        "",
      ].join("\n"),
    );
  });

  it("reads back what it writes", () => {
    const cues = captionCuesOfTrack(track);
    expect(parseCaptionFile(formatSrt(cues)).map((cue) => cue.text)).toEqual([
      "Today we learn fractions.",
      "Halves & quarters\nbold",
    ]);
    expect(parseCaptionFile(formatVtt(cues))).toEqual([
      { startUs: 500_000, endUs: 1_750_000, text: "Today we learn fractions." },
      { startUs: 3_723_456_000, endUs: 3_725_456_000, text: "Halves & quarters\n<b>bold</b>" },
    ]);
  });

  it("reads WebVTT from other tools: no hours, settings, identifiers, notes, styles and voices", () => {
    const file = [
      "\uFEFFWEBVTT - Lesson 3",
      "Kind: captions",
      "",
      "STYLE",
      "::cue { color: yellow }",
      "",
      "NOTE made by hand",
      "",
      "intro",
      "00:01.000 --> 00:03.500 align:start position:10%",
      "<v Teacher>Hello <c.loud>class</c></v>",
      "",
      "00:00.200 --> 00:00.900",
      "Earlier one",
      "",
      "00:04.000 --> 00:03.000",
      "Backwards: left out",
    ].join("\r\n");
    expect(parseCaptionFile(file)).toEqual([
      { startUs: 200_000, endUs: 900_000, text: "Earlier one" },
      { startUs: 1_000_000, endUs: 3_500_000, text: "Hello class" },
    ]);
  });

  it("reads SubRip with SSA position tags and a dot before the milliseconds", () => {
    expect(
      parseCaptionFile("1\n00:00:01.5 --> 00:00:02,25\n{\\an8}<i>Top</i> line\n\n\n2\n"),
    ).toEqual([{ startUs: 1_500_000, endUs: 2_250_000, text: "Top line" }]);
  });

  it("says so when a file has no captions", () => {
    expect(() => parseCaptionFile("Just some notes about the lesson.")).toThrow(
      /No captions were found/,
    );
  });

  it("makes caption clips that do not overlap and stay inside the timeline", () => {
    const { clips, skipped } = captionClipsFromCues(
      [
        { startUs: 0, endUs: 2_000_000, text: "One" },
        { startUs: 1_500_000, endUs: 3_000_000, text: "Overlaps" },
        { startUs: 2_000_000, endUs: 2_500_000, text: "Inside the last one" },
        { startUs: 9_000_000, endUs: 12_000_000, text: "Runs past the end" },
        { startUs: 11_000_000, endUs: 12_000_000, text: "After the end" },
      ],
      { style: STYLE, idPrefix: "imp", durationUs: 10_000_000 },
    );
    expect(clips.map((clip) => [clip.id, clip.timelineStartUs, clip.timelineDurationUs])).toEqual([
      ["imp-0", 0, 2_000_000],
      ["imp-1", 2_000_000, 1_000_000],
      ["imp-3", 9_000_000, 1_000_000],
    ]);
    expect(skipped).toBe(2);
    const shifted = captionClipsFromCues([{ startUs: 0, endUs: 1_000_000, text: "x" }], {
      style: STYLE,
      idPrefix: "s",
      durationUs: 0,
      offsetUs: 5_000_000,
    });
    expect(shifted.clips[0]?.timelineStartUs).toBe(5_000_000);
  });
});
