import * as fc from "fast-check";
import { MEDIA_FIXTURES } from "./media.js";
import { ProjectBuilder } from "./project-builder.js";
import type {
  FixtureProjectSnapshot,
  FixtureTranscriptSegment,
  FixtureTranscriptWord,
} from "./types.js";

export interface FixtureTimeRange {
  startUs: number;
  endUs: number;
}

export type FixtureClipEditCommand =
  | { type: "trim"; startDeltaUs: number; endDeltaUs: number }
  | { type: "move"; timelineStartUs: number }
  | { type: "duplicate"; timelineStartUs: number }
  | { type: "delete" };

export interface GeneratedEditScenario {
  project: FixtureProjectSnapshot;
  trackId: string;
  clipId: string;
  commands: FixtureClipEditCommand[];
}

export interface GeneratedToolCall {
  serverId: string;
  toolName: string;
  purpose: string;
  inputs: Record<string, string | number | boolean>;
  risk: "read_only" | "external_write" | "upload" | "purchase" | "publish";
  decision: "approved" | "denied";
}

const wordTextArbitrary = fc.constantFrom(
  "learn",
  "explain",
  "example",
  "because",
  "result",
  "practice",
);

export const timeRangeArbitrary: fc.Arbitrary<FixtureTimeRange> = fc
  .tuple(fc.integer({ min: 0, max: 30_000_000 }), fc.integer({ min: 1, max: 5_000_000 }))
  .map(([startUs, durationUs]) => ({ startUs, endUs: startUs + durationUs }));

export const transcriptSegmentArbitrary: fc.Arbitrary<FixtureTranscriptSegment> = fc
  .array(
    fc.record({
      text: wordTextArbitrary,
      durationUs: fc.integer({ min: 20_000, max: 500_000 }),
    }),
    { minLength: 1, maxLength: 12 },
  )
  .chain((words) =>
    fc.integer({ min: 0, max: 10_000_000 }).map((segmentStartUs) => {
      let cursorUs = segmentStartUs;
      const timedWords: FixtureTranscriptWord[] = words.map((word, index) => {
        const timedWord = {
          id: `word-generated-${String(index).padStart(4, "0")}`,
          text: word.text,
          startUs: cursorUs,
          endUs: cursorUs + word.durationUs,
          confidence: 1,
        };
        cursorUs = timedWord.endUs;
        return timedWord;
      });
      return {
        id: "segment-generated-0000",
        startUs: segmentStartUs,
        endUs: cursorUs,
        text: timedWords.map((word) => word.text).join(" "),
        words: timedWords,
      };
    }),
  );

export const transcriptSegmentsArbitrary: fc.Arbitrary<FixtureTranscriptSegment[]> = fc
  .array(
    fc.record({
      words: fc.array(wordTextArbitrary, { minLength: 1, maxLength: 8 }),
      wordDurationUs: fc.integer({ min: 20_000, max: 300_000 }),
      gapAfterUs: fc.integer({ min: 0, max: 200_000 }),
    }),
    { minLength: 1, maxLength: 8 },
  )
  .map((segments) => {
    let cursorUs = 0;
    return segments.map((segment, segmentIndex) => {
      const startUs = cursorUs;
      const words = segment.words.map((text, wordIndex) => {
        const word = {
          id: `word-generated-${segmentIndex}-${wordIndex}`,
          text,
          startUs: cursorUs,
          endUs: cursorUs + segment.wordDurationUs,
          confidence: 1,
        };
        cursorUs = word.endUs;
        return word;
      });
      const result = {
        id: `segment-generated-${segmentIndex}`,
        startUs,
        endUs: cursorUs,
        text: words.map((word) => word.text).join(" "),
        words,
      };
      cursorUs += segment.gapAfterUs;
      return result;
    });
  });

export const projectArbitrary: fc.Arbitrary<FixtureProjectSnapshot> = fc
  .record({
    seed: fc.integer({ min: 0, max: 1_000_000 }),
    durationUs: fc.integer({ min: 100_000, max: 5_000_000 }),
    timelineStartUs: fc.integer({ min: 0, max: 10_000_000 }),
    trackKind: fc.constantFrom("video" as const, "audio" as const),
    aspectRatio: fc.constantFrom("16:9" as const, "9:16" as const),
  })
  .map(({ seed, durationUs, timelineStartUs, trackKind, aspectRatio }) => {
    const builder = new ProjectBuilder(`generated-${seed}`);
    const media = trackKind === "video" ? MEDIA_FIXTURES.youtubeImage : MEDIA_FIXTURES.spokenAudio;
    const asset = builder.withAsset(media, {
      probe: { ...media.expectedProbe, durationUs },
    });
    const track = builder.withTrack(trackKind);
    builder.withClip(track.id, asset.id, {
      timelineStartUs,
      timelineDurationUs: durationUs,
      sourceDurationUs: durationUs,
    });
    if (aspectRatio === "9:16") builder.createVariant("9:16");
    return builder.build();
  });

export const editScenarioArbitrary: fc.Arbitrary<GeneratedEditScenario> = fc
  .record({
    seed: fc.integer({ min: 0, max: 1_000_000 }),
    durationUs: fc.integer({ min: 100_000, max: 5_000_000 }),
    timelineStartUs: fc.integer({ min: 0, max: 10_000_000 }),
    commands: fc.array(
      fc.oneof(
        fc.record({
          type: fc.constant("move" as const),
          timelineStartUs: fc.integer({ min: 0, max: 20_000_000 }),
        }),
        fc.record({
          type: fc.constant("duplicate" as const),
          timelineStartUs: fc.integer({ min: 0, max: 20_000_000 }),
        }),
        fc
          .record({
            type: fc.constant("trim" as const),
            startRatio: fc.integer({ min: 0, max: 25 }),
            endRatio: fc.integer({ min: 0, max: 25 }),
          })
          .map(({ type, startRatio, endRatio }) => ({
            type,
            startDeltaUs: startRatio,
            endDeltaUs: endRatio,
          })),
      ),
      { minLength: 1, maxLength: 12 },
    ),
  })
  .map(({ seed, durationUs, timelineStartUs, commands }) => {
    const builder = new ProjectBuilder(`edit-${seed}`);
    const asset = builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
      probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs },
    });
    const track = builder.withTrack("video");
    const clip = builder.withClip(track.id, asset.id, {
      timelineStartUs,
      timelineDurationUs: durationUs,
      sourceDurationUs: durationUs,
    });
    const scaledCommands = commands.map((command): FixtureClipEditCommand => {
      if (command.type !== "trim") return command;
      return {
        type: "trim",
        startDeltaUs: Math.floor((durationUs * command.startDeltaUs) / 100),
        endDeltaUs: Math.floor((durationUs * command.endDeltaUs) / 100),
      };
    });
    return {
      project: builder.build(),
      trackId: track.id,
      clipId: clip.id,
      commands: scaledCommands,
    };
  });

export const toolCallArbitrary: fc.Arbitrary<GeneratedToolCall> = fc.record({
  serverId: fc.constantFrom("research-server", "asset-catalog", "publisher"),
  toolName: fc.constantFrom("search", "upload", "purchase", "publish"),
  purpose: fc.constantFrom(
    "Find a supporting visual",
    "Store an approved export",
    "Publish an approved video",
  ),
  inputs: fc.dictionary(
    fc.stringMatching(/^[a-z][a-z0-9_]{0,10}$/),
    fc.oneof(fc.string({ maxLength: 30 }), fc.integer(), fc.boolean()),
    { maxKeys: 6 },
  ),
  risk: fc.constantFrom("read_only", "external_write", "upload", "purchase", "publish"),
  decision: fc.constantFrom("approved", "denied"),
});

/** Produces projects with exact platform ratios for export smoke-test setup. */
export const platformProjectArbitrary: fc.Arbitrary<{
  platform: "youtube" | "tiktok";
  project: FixtureProjectSnapshot;
}> = fc.constantFrom("youtube" as const, "tiktok" as const).map((platform) => {
  const builder = new ProjectBuilder(`export-${platform}`);
  const media = platform === "youtube" ? MEDIA_FIXTURES.youtubeImage : MEDIA_FIXTURES.tiktokImage;
  const asset = builder.withAsset(media);
  const track = builder.withTrack("video");
  builder.withClip(track.id, asset.id);
  if (platform === "tiktok") builder.createVariant("9:16");
  return { platform, project: builder.build() };
});
