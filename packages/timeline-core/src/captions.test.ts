import type { ProjectSnapshotV1, TranscriptV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_CAPTION_RULES,
  generateCaptionClips,
  groupCaptionCues,
  layoutCaptionLines,
  type TimedWord,
} from "./captions.js";
import { reduceEditCommand, validateEditCommand } from "./command-reducer.js";

/** Words of `texts`, each 300 ms long with 100 ms between them, from `startUs`. */
function words(texts: readonly string[], startUs = 0, stepUs = 400_000): TimedWord[] {
  return texts.map((text, index) => ({
    id: `w${String(index)}`,
    text,
    startUs: startUs + index * stepUs,
    endUs: startUs + index * stepUs + 300_000,
  }));
}

const STYLE = {
  fontFamily: "sans-serif",
  fontSizePx: 48,
  color: "#ffffff",
  backgroundColor: null,
  align: "center" as const,
};

describe("groupCaptionCues", () => {
  it("breaks at sentence ends and long pauses and keeps cues inside their words", () => {
    const sentence = words(["Today", "we", "learn", "fractions.", "A", "half"]);
    const paused: TimedWord[] = [
      ...sentence,
      { id: "late", text: "is", startUs: 10_000_000, endUs: 10_200_000 },
    ];
    expect(groupCaptionCues(paused).map((cue) => [cue.text, cue.startUs, cue.endUs])).toEqual([
      ["Today we learn fractions.", 0, 1_500_000],
      ["A half", 1_600_000, 2_300_000],
      ["is", 10_000_000, 10_200_000],
    ]);
  });

  it("limits line length, line count, duration, and reading rate", () => {
    const long = words(Array.from({ length: 40 }, (_, index) => `word${String(index)}`));
    const cues = groupCaptionCues(long);
    for (const cue of cues) {
      const lines = cue.text.split("\n");
      expect(lines.length).toBeLessThanOrEqual(2);
      expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(42);
      expect(cue.endUs - cue.startUs).toBeLessThanOrEqual(DEFAULT_CAPTION_RULES.maxDurationUs);
    }
    expect(cues.flatMap((cue) => cue.wordIds)).toEqual(long.map((word) => word.id));
    // Fast speech: 12-character words every 200 ms (60 chars/s) are split by reading rate.
    const fast = words(
      Array.from({ length: 6 }, () => "abcdefghijkl"),
      0,
      200_000,
    );
    expect(groupCaptionCues(fast).every((cue) => cue.wordIds.length <= 2)).toBe(true);
  });

  it("does not join words across a cut", () => {
    const cut: TimedWord[] = [
      { id: "a", text: "one", startUs: 0, endUs: 300_000, group: "0" },
      { id: "b", text: "two", startUs: 300_000, endUs: 600_000, group: "-5000000" },
    ];
    expect(groupCaptionCues(cut).map((cue) => cue.text)).toEqual(["one", "two"]);
  });

  it("balances two lines", () => {
    expect(
      layoutCaptionLines(
        ["Fractions", "describe", "parts", "of", "a", "whole", "number", "today"],
        42,
        2,
      ),
    ).toBe("Fractions describe parts\nof a whole number today");
    expect(layoutCaptionLines(["Short", "text"], 42, 2)).toBe("Short text");
  });
});

/** The lecture's source 0-4 s at 0-4 s and source 6-10 s at 4-8 s, with linked audio. */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("captions");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 10_000_000 },
  });
  builder.withTrack("video", { id: "video" });
  builder.withTrack("audio", { id: "audio" });
  builder.withTrack("caption", { id: "captions" });
  for (const track of ["video", "audio"]) {
    builder.withClip(track, "lecture", {
      id: `${track}-1`,
      timelineStartUs: 0,
      timelineDurationUs: 4_000_000,
      sourceStartUs: 0,
      sourceDurationUs: 4_000_000,
    });
    builder.withClip(track, "lecture", {
      id: `${track}-2`,
      timelineStartUs: 4_000_000,
      timelineDurationUs: 4_000_000,
      sourceStartUs: 6_000_000,
      sourceDurationUs: 4_000_000,
    });
  }
  const snapshot = builder.build();
  const transcript: TranscriptV1 = {
    schemaVersion: 1,
    id: "t",
    assetId: "lecture",
    language: "en",
    status: "completed",
    failedRanges: [],
    segments: [
      {
        id: "s",
        text: "",
        startUs: 0,
        endUs: 10_000_000,
        words: [
          ["Halves", 3_000_000, 3_400_000],
          ["and", 3_500_000, 3_900_000],
          ["cut", 4_500_000, 5_000_000],
          ["quarters", 6_100_000, 6_600_000],
          ["matter.", 6_700_000, 7_200_000],
        ].map(([text, startUs, endUs], index) => ({
          id: `w${String(index)}`,
          text: text as string,
          startUs: startUs as number,
          endUs: endUs as number,
          confidence: null,
        })),
      },
    ],
  };
  snapshot.transcripts["t"] = transcript;
  return snapshot;
}

describe("generateCaptionClips", () => {
  it("places words where the timeline shows them, once, and splits at cuts", () => {
    const snapshot = lesson();
    const clips = generateCaptionClips(snapshot, "t", { style: STYLE, idPrefix: "cap" });
    expect(
      clips.map((clip) => [
        clip.id,
        clip.generatedContent?.type === "caption" ? clip.generatedContent.text : "",
        clip.timelineStartUs,
        clip.timelineStartUs + clip.timelineDurationUs,
      ]),
    ).toEqual([
      ["cap-0", "Halves and", 3_000_000, 3_900_000],
      // "cut" (source 4.5 s) was removed from the timeline; the next words come after a cut.
      ["cap-1", "quarters matter.", 4_100_000, 5_200_000],
    ]);
    expect(
      snapshot.variants[snapshot.activeVariantId]?.tracks.find((track) => track.id === "captions")
        ?.clips,
    ).toEqual([]);
  });

  it("is applied as one caption-track edit that leaves the transcript alone", () => {
    const snapshot = lesson();
    const clips = generateCaptionClips(snapshot, "t", { style: STYLE, idPrefix: "cap" });
    const command = {
      type: "set_caption_clips" as const,
      variantId: snapshot.activeVariantId,
      trackId: "captions",
      clips,
    };
    expect(validateEditCommand(snapshot, command)).toEqual({ valid: true });
    const next = reduceEditCommand(snapshot, command);
    expect(
      next.variants[next.activeVariantId]?.tracks.find((track) => track.id === "captions")?.clips,
    ).toHaveLength(2);
    expect(next.transcripts).toEqual(snapshot.transcripts);

    // Captions only on caption tracks, without overlaps, unique IDs, and inside the timeline.
    expect(validateEditCommand(snapshot, { ...command, trackId: "video" })).toMatchObject({
      valid: false,
    });
    const [first, second] = clips;
    if (first === undefined || second === undefined) throw new Error("Expected two captions");
    expect(
      validateEditCommand(snapshot, {
        ...command,
        clips: [first, { ...second, timelineStartUs: 3_500_000 }],
      }),
    ).toMatchObject({ valid: false });
    expect(
      validateEditCommand(snapshot, { ...command, clips: [first, { ...second, id: "video-1" }] }),
    ).toMatchObject({ valid: false });
    expect(
      validateEditCommand(snapshot, {
        ...command,
        clips: [{ ...second, timelineStartUs: 7_500_000 }],
      }),
    ).toMatchObject({ valid: false });
    expect(
      validateEditCommand(snapshot, {
        ...command,
        clips: [{ ...first, assetId: "lecture", generatedContent: null }],
      }),
    ).toMatchObject({ valid: false });
  });

  it("adds tracks with unique IDs", () => {
    const snapshot = lesson();
    const command = {
      type: "add_track" as const,
      variantId: snapshot.activeVariantId,
      track: { id: "captions-2", kind: "caption" as const, order: 5, rippleEnabled: true },
    };
    expect(
      reduceEditCommand(snapshot, command).variants[snapshot.activeVariantId]?.tracks.at(-1),
    ).toEqual({ ...command.track, clips: [] });
    expect(
      validateEditCommand(snapshot, { ...command, track: { ...command.track, id: "captions" } }),
    ).toMatchObject({ valid: false });
  });
});
