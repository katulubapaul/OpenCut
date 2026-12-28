import type { ProjectSnapshotV1, TranscriptV1 } from "@opencut/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  DEFAULT_CAPTION_RULES,
  generateCaptionClips,
  groupCaptionCues,
  type TimedWord,
} from "./captions.js";

/*
 * Design Property 4: Caption Timing Is Contained by Transcript Timing (Requirement 3.4).
 *
 * For every valid ordered set of Transcript segments, Caption generation shall produce
 * ordered, non-negative Caption intervals whose text is derived from the covered
 * Transcript words and whose boundaries remain within the covered Transcript interval.
 *
 * Generated words carry punctuation, pauses of every length, fast and slow speech, and
 * occasional long words. Captions are checked both from words directly and after
 * placement on a Timeline at an offset.
 */

const PROPERTY_TIMEOUT_MS = 60_000;

const wordTextArbitrary = fc.oneof(
  {
    weight: 8,
    arbitrary: fc.constantFrom(
      "we",
      "learn",
      "fractions",
      "a",
      "half",
      "is",
      "one",
      "of",
      "two",
      "equal",
      "parts",
      "today",
    ),
  },
  {
    weight: 2,
    arbitrary: fc.constantFrom("parts.", "halves,", "right?", "wow!", "so;", "note:", '"quoted."'),
  },
  { weight: 1, arbitrary: fc.stringMatching(/^[a-z]{20,60}$/) },
);

/** Ordered, non-overlapping segments of ordered, non-overlapping words. */
const segmentsArbitrary = fc
  .array(
    fc.record({
      gapBeforeUs: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 2_000_000 })),
      words: fc.array(
        fc.record({
          text: wordTextArbitrary,
          durationUs: fc.integer({ min: 1, max: 900_000 }),
          gapAfterUs: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 1_200_000 })),
        }),
        { minLength: 1, maxLength: 25 },
      ),
    }),
    { minLength: 1, maxLength: 8 },
  )
  .map((segments) => {
    let cursorUs = 0;
    return segments.map((segment, segmentIndex) => {
      cursorUs += segment.gapBeforeUs;
      const startUs = cursorUs;
      const words = segment.words.map((word, wordIndex) => {
        const timed = {
          id: `w-${String(segmentIndex)}-${String(wordIndex)}`,
          text: word.text,
          startUs: cursorUs,
          endUs: cursorUs + word.durationUs,
          confidence: null,
        };
        cursorUs = timed.endUs + word.gapAfterUs;
        return timed;
      });
      const endUs = words.at(-1)?.endUs ?? startUs + 1;
      cursorUs = Math.max(cursorUs, endUs);
      return {
        id: `s-${String(segmentIndex)}`,
        text: words.map((word) => word.text).join(" "),
        startUs,
        endUs,
        words,
      };
    });
  });

type Segments = fc.Arbitrary<TranscriptV1["segments"]> extends fc.Arbitrary<infer T> ? T : never;

function allWords(segments: Segments): TimedWord[] {
  return segments.flatMap((segment) => segment.words);
}

/** The checks of Property 4 for cues made from `words`. */
function expectContained(
  cues: readonly { text: string; startUs: number; endUs: number; wordIds: readonly string[] }[],
  words: readonly TimedWord[],
): void {
  const byId = new Map(words.map((word) => [word.id, word]));
  // Every word is in exactly one cue, in order.
  expect(cues.flatMap((cue) => cue.wordIds)).toEqual(words.map((word) => word.id));
  let previousEndUs = 0;
  for (const cue of cues) {
    const covered = cue.wordIds.map((id) => byId.get(id));
    if (covered.some((word) => word === undefined)) throw new Error("Cue covers an unknown word");
    const first = covered[0];
    const last = covered.at(-1);
    if (first === undefined || last === undefined) throw new Error("Empty cue");
    // Ordered, non-negative, non-empty intervals.
    expect(cue.startUs).toBeGreaterThanOrEqual(0);
    expect(cue.endUs).toBeGreaterThan(cue.startUs);
    expect(cue.startUs).toBeGreaterThanOrEqual(previousEndUs);
    previousEndUs = cue.endUs;
    // Within the covered Transcript interval.
    expect(cue.startUs).toBe(Math.min(...covered.map((word) => word?.startUs ?? Infinity)));
    expect(cue.endUs).toBe(Math.max(...covered.map((word) => word?.endUs ?? -Infinity)));
    expect(cue.startUs).toBeGreaterThanOrEqual(first.startUs);
    expect(cue.endUs).toBeLessThanOrEqual(last.endUs);
    // Text is the covered words, in order, only broken into lines.
    expect(cue.text.split(/[ \n]/)).toEqual(covered.map((word) => word?.text.trim()));
    const lines = cue.text.split("\n");
    expect(lines.length).toBeLessThanOrEqual(DEFAULT_CAPTION_RULES.maxLines);
    for (const line of lines) {
      if (line.includes(" "))
        expect(line.length).toBeLessThanOrEqual(DEFAULT_CAPTION_RULES.maxCharsPerLine);
    }
    if (covered.length > 1) {
      expect(cue.endUs - cue.startUs).toBeLessThanOrEqual(DEFAULT_CAPTION_RULES.maxDurationUs);
    }
  }
}

function snapshotWith(segments: Segments, timelineOffsetUs: number): ProjectSnapshotV1 {
  const sourceEndUs = Math.max(1, ...segments.map((segment) => segment.endUs));
  const durationUs = sourceEndUs;
  const stream = {
    index: 0,
    kind: "audio" as const,
    codec: "aac",
    durationUs,
    width: null,
    height: null,
    frameRate: null,
    sampleRate: 48_000,
    channels: 1,
  };
  return {
    schemaVersion: 1,
    projectId: "project",
    revision: 1,
    name: "Property 4",
    settings: { autosaveInactivityMs: 2_000, previewQuality: "full" },
    assets: {
      talk: {
        id: "talk",
        kind: "audio",
        sourceUri: "file:///media/talk.wav",
        fingerprint: "sha256:talk",
        probe: { format: "wav", durationUs, sizeBytes: 1, streams: [stream] },
        proxy: null,
        availability: "available",
      },
    },
    transcripts: {
      t: {
        schemaVersion: 1,
        id: "t",
        assetId: "talk",
        language: "en",
        status: "completed",
        failedRanges: [],
        segments,
      },
    },
    variants: {
      main: {
        id: "main",
        derivedFromVariantId: null,
        aspectRatio: "16:9",
        durationUs: timelineOffsetUs + durationUs,
        safeZonePreset: "youtube",
        tracks: [
          {
            id: "audio",
            kind: "audio",
            order: 0,
            rippleEnabled: true,
            clips: [
              {
                id: "talk-clip",
                assetId: "talk",
                timelineStartUs: timelineOffsetUs,
                timelineDurationUs: durationUs,
                sourceStartUs: 0,
                sourceDurationUs: durationUs,
                transform: null,
                gain: 1,
                generatedContent: null,
              },
            ],
          },
          { id: "captions", kind: "caption", order: 1, rippleEnabled: true, clips: [] },
        ],
      },
    },
    activeVariantId: "main",
    history: { cursor: 0, entries: [] },
  };
}

describe("Design Property 4: Caption Timing Is Contained by Transcript Timing", () => {
  it(
    "groups words into ordered captions inside their words' interval",
    () => {
      fc.assert(
        fc.property(segmentsArbitrary, (segments) => {
          const words = allWords(segments);
          expectContained(groupCaptionCues(words), words);
        }),
        { numRuns: 250 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );

  it(
    "keeps generated caption Clips inside the Timeline position of their words",
    () => {
      fc.assert(
        fc.property(
          segmentsArbitrary,
          fc.integer({ min: 0, max: 30_000_000 }),
          (segments, offsetUs) => {
            const snapshot = snapshotWith(segments, offsetUs);
            const clips = generateCaptionClips(snapshot, "t", {
              style: {
                fontFamily: "sans-serif",
                fontSizePx: 40,
                color: "#fff",
                backgroundColor: null,
                align: "center",
              },
              idPrefix: "c",
            });
            const shifted = allWords(segments).map((word) => ({
              ...word,
              startUs: word.startUs + offsetUs,
              endUs: word.endUs + offsetUs,
            }));
            // Same cues as grouping the words at their Timeline position.
            const cues = clips.map((clip) => ({
              text: clip.generatedContent?.type === "caption" ? clip.generatedContent.text : "",
              startUs: clip.timelineStartUs,
              endUs: clip.timelineStartUs + clip.timelineDurationUs,
              wordIds:
                groupCaptionCues(shifted).find((cue) => cue.startUs === clip.timelineStartUs)
                  ?.wordIds ?? [],
            }));
            expectContained(cues, shifted);
            for (const clip of clips) {
              expect(clip).toMatchObject({
                assetId: null,
                sourceStartUs: 0,
                sourceDurationUs: clip.timelineDurationUs,
              });
            }
          },
        ),
        { numRuns: 250 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
