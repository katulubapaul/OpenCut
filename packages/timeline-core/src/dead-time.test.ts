import type { ClipV1, ProjectSnapshotV1, SourceAssetV1, TimeRange } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { reduceEditCommand, validateEditCommand } from "./command-reducer.js";
import {
  DEFAULT_DEAD_TIME_OPTIONS,
  findDeadTime,
  speedUpMapping,
  speedUpSavingUs,
} from "./dead-time.js";
import { validateProject } from "./domain-models.js";

const S = 1_000_000;

/** A video with sound, `seconds` long. */
const probe = (seconds: number): SourceAssetV1["probe"] => ({
  format: "mov,mp4",
  durationUs: seconds * S,
  sizeBytes: 1,
  streams: [
    { ...MEDIA_FIXTURES.youtubeImage.expectedProbe.streams[0]!, kind: "video", durationUs: null },
    {
      index: 1,
      kind: "audio",
      codec: "aac",
      durationUs: null,
      width: null,
      height: null,
      frameRate: null,
      sampleRate: 48_000,
      channels: 2,
    },
  ],
});

const word = (id: string, startUs: number, endUs: number) => ({
  id,
  text: id,
  startUs,
  endUs,
  confidence: 1,
});

/**
 * A 20 s screen recording at 0-20 s, with speech at 0-3 s, 9-12 s and 18-20 s (so pauses
 * of 6 s and 6 s), a caption over 2-10 s, a slide picture at 20-25 s, and a title on a
 * Track without ripple at 15-16 s.
 */
function lesson(options: { music?: TimeRange; transcribed?: boolean } = {}): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("dead-time");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "rec", kind: "video", probe: probe(20) });
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "slide" });
  builder.withTrack("video", { id: "v" });
  builder.withTrack("audio", { id: "a" });
  builder.withTrack("caption", { id: "c" });
  builder.withTrack("graphic", { id: "titles", rippleEnabled: false });
  builder.withClip("v", "rec", {
    id: "screen",
    timelineStartUs: 0,
    timelineDurationUs: 20 * S,
    sourceStartUs: 0,
    sourceDurationUs: 20 * S,
    gain: 1,
    fadeInUs: 500_000,
    fadeOutUs: 500_000,
  } as Partial<ClipV1>);
  builder.withClip("v", "slide", {
    id: "end-card",
    timelineStartUs: 20 * S,
    timelineDurationUs: 5 * S,
    sourceStartUs: 0,
    sourceDurationUs: 5 * S,
    gain: null,
  } as Partial<ClipV1>);
  builder.withClip("c", null, {
    id: "cap",
    timelineStartUs: 2 * S,
    timelineDurationUs: 8 * S,
    sourceStartUs: 0,
    sourceDurationUs: 8 * S,
    generatedContent: {
      type: "caption",
      text: "Now we wait",
      style: {
        fontFamily: "sans-serif",
        fontSizePx: 40,
        color: "#fff",
        backgroundColor: null,
        align: "center",
      },
    },
  } as Partial<ClipV1>);
  builder.withClip("titles", null, {
    id: "title",
    timelineStartUs: 15 * S,
    timelineDurationUs: S,
    sourceStartUs: 0,
    sourceDurationUs: S,
    generatedContent: { type: "emphasis", label: "Tip" },
  } as Partial<ClipV1>);
  if (options.music !== undefined) {
    builder.withAsset(MEDIA_FIXTURES.spokenAudio, {
      id: "music",
      probe: { ...MEDIA_FIXTURES.spokenAudio.expectedProbe, durationUs: 60 * S },
    });
    builder.withClip("a", "music", {
      id: "tune",
      timelineStartUs: options.music.startUs,
      timelineDurationUs: options.music.endUs - options.music.startUs,
      sourceStartUs: 0,
      sourceDurationUs: options.music.endUs - options.music.startUs,
      gain: 0.3,
    } as Partial<ClipV1>);
  }
  if (options.transcribed !== false) {
    builder.withTranscript("rec", [
      { id: "s1", text: "a", startUs: 0, endUs: 3 * S, words: [word("hello", 0, 3 * S)] },
      { id: "s2", text: "b", startUs: 9 * S, endUs: 12 * S, words: [word("now", 9 * S, 12 * S)] },
      {
        id: "s3",
        text: "c",
        startUs: 18 * S,
        endUs: 20 * S,
        words: [word("done", 18 * S, 20 * S)],
      },
    ]);
  }
  return builder.build();
}

const clipsOf = (snapshot: ProjectSnapshotV1, trackId: string) =>
  snapshot.variants[snapshot.activeVariantId]!.tracks.find((track) => track.id === trackId)!
    .clips.map((clip) => ({
      id: clip.id,
      at: clip.timelineStartUs,
      length: clip.timelineDurationUs,
      from: clip.sourceStartUs,
      source: clip.sourceDurationUs,
      fadeIn: clip.fadeInUs,
      fadeOut: clip.fadeOutUs,
    }))
    .sort((a, b) => a.at - b.at);

describe("speeding up parts of the Timeline", () => {
  it("maps times: inside a range faster, after it earlier by the time saved", () => {
    const map = speedUpMapping(
      [
        { startUs: 4 * S, endUs: 8 * S },
        { startUs: 12 * S, endUs: 16 * S },
      ],
      4,
    );
    expect([0, 4, 6, 8, 10, 12, 16, 20].map((t) => map(t * S) / S)).toEqual([
      0, 4, 4.5, 5, 7, 9, 10, 14,
    ]);
    expect(speedUpSavingUs([{ startUs: 0, endUs: 3 }], 2)).toBe(1);
  });

  it("splits video and sound, shortens text and pictures, and moves the rest earlier", () => {
    const snapshot = lesson();
    const command = {
      type: "speed_up_timeline_ranges" as const,
      variantId: snapshot.activeVariantId,
      ranges: [
        { startUs: 3_300_000, endUs: 8_700_000 },
        { startUs: 12_300_000, endUs: 17_700_000 },
      ],
      speed: 4,
    };
    expect(validateEditCommand(snapshot, command)).toEqual({ valid: true });
    const after = reduceEditCommand(snapshot, command);
    expect(validateProject(after).success).toBe(true);
    // 5.4 s plays in 1.35 s, twice: 8.1 s saved.
    expect(after.variants[after.activeVariantId]!.durationUs).toBe(25 * S - 8_100_000);
    expect(clipsOf(after, "v")).toEqual([
      // Speech at normal speed keeps the fade in; the last piece keeps the fade out.
      {
        id: "screen",
        at: 0,
        length: 3_300_000,
        from: 0,
        source: 3_300_000,
        fadeIn: 500_000,
        fadeOut: undefined,
      },
      {
        id: "screen~fast-3300000",
        at: 3_300_000,
        length: 1_350_000,
        from: 3_300_000,
        source: 5_400_000,
        fadeIn: undefined,
        fadeOut: undefined,
      },
      {
        id: "screen~fast-8700000",
        at: 4_650_000,
        length: 3_600_000,
        from: 8_700_000,
        source: 3_600_000,
        fadeIn: undefined,
        fadeOut: undefined,
      },
      {
        id: "screen~fast-12300000",
        at: 8_250_000,
        length: 1_350_000,
        from: 12_300_000,
        source: 5_400_000,
        fadeIn: undefined,
        fadeOut: undefined,
      },
      {
        id: "screen~fast-17700000",
        at: 9_600_000,
        length: 2_300_000,
        from: 17_700_000,
        source: 2_300_000,
        fadeIn: undefined,
        fadeOut: 500_000,
      },
      // The picture after it moves earlier.
      {
        id: "end-card",
        at: 11_900_000,
        length: 5 * S,
        from: 0,
        source: 5 * S,
        fadeIn: undefined,
        fadeOut: undefined,
      },
    ]);
    // The caption over 2-10 s ends where 10 s now is.
    expect(clipsOf(after, "c")[0]).toMatchObject({ at: 2 * S, length: 3_950_000 });
    // A Track without ripple stays, as for a removal.
    expect(clipsOf(after, "titles")[0]).toMatchObject({ at: 15 * S });
  });

  it("refuses ranges out of order, past the end, over a Transition or too fast", () => {
    const snapshot = lesson();
    const check = (ranges: TimeRange[], speed = 4, from = snapshot) =>
      validateEditCommand(from, {
        type: "speed_up_timeline_ranges",
        variantId: from.activeVariantId,
        ranges,
        speed,
      });
    expect(
      check([
        { startUs: 5 * S, endUs: 6 * S },
        { startUs: 4 * S, endUs: 7 * S },
      ]),
    ).toMatchObject({ errors: ["The ranges must be in order, without overlaps"] });
    expect(check([{ startUs: 24 * S, endUs: 26 * S }])).toMatchObject({ valid: false });

    const fast = reduceEditCommand(snapshot, {
      type: "set_clip_speed",
      variantId: snapshot.activeVariantId,
      trackId: "v",
      clipId: "screen",
      speed: 2,
      ripple: true,
    });
    expect(check([{ startUs: 2 * S, endUs: 3 * S }], 4, fast)).toMatchObject({
      errors: ["Clip screen already plays too fast to be sped up 4 times: it would go over 400%"],
    });
    expect(check([{ startUs: 2 * S, endUs: 3 * S }], 2, fast)).toEqual({ valid: true });

    const faded = reduceEditCommand(snapshot, {
      type: "set_transition",
      variantId: snapshot.activeVariantId,
      trackId: "v",
      transition: {
        id: "t",
        kind: "fade",
        // A fade to black at the end of the recording.
        fromClipId: "screen",
        toClipId: null,
        durationUs: 500_000,
        easing: "linear",
        audioCrossfade: false,
      },
    });
    expect(check([{ startUs: 19 * S, endUs: 19_800_000 }], 4, faded)).toMatchObject({
      errors: ["A range overlaps a Transition on track v"],
    });
  });
});

describe("finding dead time", () => {
  it("finds the pauses between words, keeping a natural pause next to each", () => {
    const plan = findDeadTime(lesson());
    expect(plan.ranges).toEqual([
      { startUs: 3_300_000, endUs: 8_700_000 },
      { startUs: 12_300_000, endUs: 17_700_000 },
    ]);
    expect(plan.savedUs).toBe(8_100_000);
    expect(plan.skipped).toEqual([]);
    expect(plan.untranscribedClips).toBe(0);
    // Shorter than the minimum pause: nothing.
    expect(
      findDeadTime(lesson(), { ...DEFAULT_DEAD_TIME_OPTIONS, minPauseUs: 7 * S }).ranges,
    ).toEqual([]);
  });

  it("leaves music and other untranscribed sound alone, and says why", () => {
    const plan = findDeadTime(lesson({ music: { startUs: 10 * S, endUs: 30 * S } }));
    expect(plan.ranges).toEqual([{ startUs: 3_300_000, endUs: 8_700_000 }]);
    expect(plan.skipped).toEqual([
      { range: { startUs: 12_300_000, endUs: 17_700_000 }, reason: "other_sound" },
    ]);
    expect(plan.untranscribedClips).toBe(1);
    // Without a Transcript there is nothing to go by.
    const none = findDeadTime(lesson({ transcribed: false }));
    expect(none.ranges).toEqual([]);
    expect(none.untranscribedClips).toBe(1);
  });

  it("gives ranges the command accepts, and a failed stretch of a Transcript counts as speech", () => {
    const snapshot = lesson();
    const plan = findDeadTime(snapshot, { ...DEFAULT_DEAD_TIME_OPTIONS, speed: 3 });
    const after = reduceEditCommand(snapshot, {
      type: "speed_up_timeline_ranges",
      variantId: snapshot.activeVariantId,
      ranges: plan.ranges,
      speed: 3,
    });
    expect(after.variants[after.activeVariantId]!.durationUs).toBe(25 * S - plan.savedUs);

    const unsure = structuredClone(snapshot);
    const transcript = Object.values(unsure.transcripts)[0]!;
    unsure.transcripts[transcript.id] = {
      ...transcript,
      status: "partial",
      failedRanges: [{ startUs: 5 * S, endUs: 7 * S }],
    };
    expect(findDeadTime(unsure).ranges).toEqual([
      { startUs: 3_300_000, endUs: 4_700_000 },
      { startUs: 7_300_000, endUs: 8_700_000 },
      { startUs: 12_300_000, endUs: 17_700_000 },
    ]);
  });
});

describe("speeding up any pauses", () => {
  it("keeps the project valid, shortens it by the time saved, and keeps every source frame", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 1, max: 249 }), { minLength: 2, maxLength: 12 }),
        fc.constantFrom(1.5, 2, 3, 4),
        (cuts, speed) => {
          const snapshot = lesson();
          const points = [...cuts].sort((a, b) => a - b).map((tenth) => tenth * 100_000);
          const ranges: TimeRange[] = [];
          for (let index = 0; index + 1 < points.length; index += 2) {
            ranges.push({ startUs: points[index]!, endUs: points[index + 1]! });
          }
          const after = reduceEditCommand(snapshot, {
            type: "speed_up_timeline_ranges",
            variantId: snapshot.activeVariantId,
            ranges,
            speed,
          });
          expect(validateProject(after).success).toBe(true);
          // The end card, last on the video Track, ends earlier by the time saved. (The
          // title on the Track without ripple stays at 15-16 s.)
          const endCard = clipsOf(after, "v").find((clip) => clip.id === "end-card")!;
          expect(endCard.at + endCard.length).toBe(25 * S - speedUpSavingUs(ranges, speed));
          // The recording's pieces still play all of it, in order, without gaps.
          const pieces = clipsOf(after, "v").filter((clip) => clip.id.startsWith("screen"));
          let sourceUs = 0;
          let atUs = 0;
          for (const piece of pieces) {
            expect(piece.from).toBe(sourceUs);
            expect(piece.at).toBe(atUs);
            sourceUs += piece.source;
            atUs += piece.length;
          }
          expect(sourceUs).toBe(20 * S);
        },
      ),
      { numRuns: 200 },
    );
  });
});
