import type { ClipV1, ProjectSnapshotV1, TimeRange, TrackV1 } from "@opencut/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { reduceEditCommand } from "./command-reducer.js";
import { proposeTranscriptRemoval } from "./transcript-mapping.js";

/*
 * Design Property 3: Transcript Range Mapping and Ripple Removal (Requirements 3.2, 3.3).
 *
 * For every valid Timeline and every valid Transcript range, proposing removal shall
 * identify the corresponding Timeline interval without mutation, and approving that
 * proposal shall remove exactly the mapped interval from ripple-enabled Tracks while
 * shifting every later Clip earlier by the removed duration.
 *
 * Generated Timelines place parts of one 60 s lecture (the Transcript's asset) on a
 * video Track, often with a linked audio Clip at the same position, among Clips of other
 * media, with Captions on a caption Track and a Track that does not ripple. The oracle
 * is an independent interval model: the expected mapped intervals, and for each Track
 * the pieces of every Clip outside them, moved earlier by the removed time before them.
 */

const PROPERTY_TIMEOUT_MS = 60_000;
const LECTURE_US = 60_000_000;
const OTHER_US = 60_000_000;
const STYLE = {
  fontFamily: "sans-serif",
  fontSizePx: 40,
  color: "#fff",
  backgroundColor: null,
  align: "center" as const,
};

interface LecturePart {
  readonly sourceStartUs: number;
  readonly durationUs: number;
  readonly gapBeforeUs: number;
  readonly linkedAudio: boolean;
  /** A Clip of other media placed in the gap before this part, when it fits. */
  readonly otherInGap: boolean;
}

interface RangePick {
  /** Which lecture part the range starts near, or a free range when `anchored` is false. */
  readonly anchored: boolean;
  readonly partPick: number;
  readonly offsetUs: number;
  readonly lengthUs: number;
}

interface Scenario {
  readonly parts: readonly LecturePart[];
  readonly captions: readonly { readonly startUs: number; readonly durationUs: number }[];
  readonly fixedClips: readonly { readonly startUs: number; readonly durationUs: number }[];
  readonly range: RangePick;
}

const partArbitrary: fc.Arbitrary<LecturePart> = fc.record({
  sourceStartUs: fc.integer({ min: 0, max: LECTURE_US - 100_000 }),
  durationUs: fc.integer({ min: 50_000, max: 8_000_000 }),
  gapBeforeUs: fc.oneof(fc.constant(0), fc.integer({ min: 1, max: 3_000_000 })),
  linkedAudio: fc.boolean(),
  otherInGap: fc.boolean(),
});

const scenarioArbitrary: fc.Arbitrary<Scenario> = fc.record({
  parts: fc.array(partArbitrary, { minLength: 1, maxLength: 6 }),
  captions: fc.array(
    fc.record({
      startUs: fc.integer({ min: 0, max: 40_000_000 }),
      durationUs: fc.integer({ min: 10_000, max: 3_000_000 }),
    }),
    { maxLength: 5 },
  ),
  fixedClips: fc.array(
    fc.record({
      startUs: fc.integer({ min: 0, max: 40_000_000 }),
      durationUs: fc.integer({ min: 10_000, max: 4_000_000 }),
    }),
    { maxLength: 3 },
  ),
  // Mostly near a part, so most cases remove something; sometimes anywhere.
  range: fc.record({
    anchored: fc.oneof(
      { weight: 4, arbitrary: fc.constant(true) },
      { weight: 1, arbitrary: fc.constant(false) },
    ),
    partPick: fc.nat({ max: 100 }),
    offsetUs: fc.integer({ min: -3_000_000, max: 8_000_000 }),
    lengthUs: fc.integer({ min: 1, max: 20_000_000 }),
  }),
});

/** The Transcript (source) range a scenario removes, within the lecture. */
function sourceRangeOf(scenario: Scenario): TimeRange {
  const { range } = scenario;
  const part = scenario.parts[range.partPick % scenario.parts.length];
  const base = range.anchored
    ? (part?.sourceStartUs ?? 0) + range.offsetUs
    : Math.abs(range.offsetUs) * 7;
  const startUs = Math.min(Math.max(0, base), LECTURE_US - 1);
  return { startUs, endUs: Math.min(LECTURE_US, startUs + range.lengthUs) };
}

function clip(
  id: string,
  assetId: string | null,
  timelineStartUs: number,
  durationUs: number,
  sourceStartUs: number,
): ClipV1 {
  return {
    id,
    assetId,
    timelineStartUs,
    timelineDurationUs: durationUs,
    sourceStartUs,
    sourceDurationUs: durationUs,
    transform: null,
    gain: assetId === null ? null : 1,
    generatedContent: assetId === null ? { type: "caption", text: id, style: STYLE } : null,
  };
}

function buildSnapshot(scenario: Scenario): ProjectSnapshotV1 {
  const video: ClipV1[] = [];
  const audio: ClipV1[] = [];
  let cursorUs = 0;
  scenario.parts.forEach((part, index) => {
    const durationUs = Math.min(part.durationUs, LECTURE_US - part.sourceStartUs);
    if (part.otherInGap && part.gapBeforeUs >= 20_000) {
      video.push(clip(`other-${String(index)}`, "other", cursorUs, part.gapBeforeUs, 0));
    }
    cursorUs += part.gapBeforeUs;
    video.push(
      clip(`lecture-${String(index)}`, "lecture", cursorUs, durationUs, part.sourceStartUs),
    );
    if (part.linkedAudio)
      audio.push(
        clip(`lecture-audio-${String(index)}`, "lecture", cursorUs, durationUs, part.sourceStartUs),
      );
    cursorUs += durationUs;
  });
  // Captions without overlaps, inside the lecture's span.
  const captions: ClipV1[] = [];
  let captionEndUs = 0;
  for (const [index, caption] of [...scenario.captions]
    .sort((a, b) => a.startUs - b.startUs)
    .entries()) {
    const startUs = Math.max(caption.startUs, captionEndUs);
    const endUs = Math.min(startUs + caption.durationUs, cursorUs);
    if (endUs <= startUs) continue;
    captions.push(clip(`caption-${String(index)}`, null, startUs, endUs - startUs, 0));
    captionEndUs = endUs;
  }
  const fixed = scenario.fixedClips.map((item, index) =>
    clip(`fixed-${String(index)}`, "other", item.startUs, item.durationUs, 0),
  );
  const tracks: TrackV1[] = [
    { id: "video", kind: "video", order: 0, rippleEnabled: true, clips: video },
    { id: "audio", kind: "audio", order: 1, rippleEnabled: true, clips: audio },
    { id: "captions", kind: "caption", order: 2, rippleEnabled: true, clips: captions },
    { id: "fixed", kind: "video", order: 3, rippleEnabled: false, clips: fixed },
  ];
  const durationUs = Math.max(
    0,
    ...tracks.flatMap((track) =>
      track.clips.map((item) => item.timelineStartUs + item.timelineDurationUs),
    ),
  );
  const probe = (durationUs: number) => ({
    format: "mp4",
    durationUs,
    sizeBytes: 1,
    streams: [
      {
        index: 0,
        kind: "video" as const,
        codec: "h264",
        durationUs,
        width: 1280,
        height: 720,
        frameRate: 30,
        sampleRate: null,
        channels: null,
      },
      {
        index: 1,
        kind: "audio" as const,
        codec: "aac",
        durationUs,
        width: null,
        height: null,
        frameRate: null,
        sampleRate: 48_000,
        channels: 2,
      },
    ],
  });
  const asset = (id: string, durationUs: number) => ({
    id,
    kind: "video" as const,
    sourceUri: `file:///media/${id}.mp4`,
    fingerprint: `sha256:${id}`,
    probe: probe(durationUs),
    proxy: null,
    availability: "available" as const,
  });
  return {
    schemaVersion: 1,
    projectId: "project",
    revision: 3,
    name: "Property 3",
    settings: { autosaveInactivityMs: 2_000, previewQuality: "full" },
    assets: { lecture: asset("lecture", LECTURE_US), other: asset("other", OTHER_US) },
    transcripts: {},
    variants: {
      main: {
        id: "main",
        derivedFromVariantId: null,
        aspectRatio: "16:9",
        durationUs,
        tracks,
        safeZonePreset: "youtube",
      },
    },
    activeVariantId: "main",
    history: { cursor: 0, entries: [] },
  };
}

/** Oracle: the Timeline intervals where the lecture shows the source range. */
function expectedIntervals(snapshot: ProjectSnapshotV1, range: TimeRange): TimeRange[] {
  const intervals: TimeRange[] = [];
  for (const track of snapshot.variants["main"]?.tracks ?? []) {
    for (const item of track.clips) {
      if (item.assetId !== "lecture") continue;
      const start = Math.max(range.startUs, item.sourceStartUs);
      const end = Math.min(range.endUs, item.sourceStartUs + item.sourceDurationUs);
      if (end > start) {
        const offset = item.timelineStartUs - item.sourceStartUs;
        intervals.push({ startUs: start + offset, endUs: end + offset });
      }
    }
  }
  intervals.sort((a, b) => a.startUs - b.startUs);
  const merged: TimeRange[] = [];
  for (const interval of intervals) {
    const last = merged.at(-1);
    if (last !== undefined && interval.startUs <= last.endUs) {
      merged[merged.length - 1] = {
        startUs: last.startUs,
        endUs: Math.max(last.endUs, interval.endUs),
      };
    } else merged.push(interval);
  }
  return merged;
}

/** Time removed before Timeline time `t`. */
function removedBefore(removed: readonly TimeRange[], t: number): number {
  return removed.reduce(
    (total, range) => total + Math.max(0, Math.min(t, range.endUs) - range.startUs),
    0,
  );
}

type Piece = [assetId: string | null, startUs: number, durationUs: number, sourceStartUs: number];

/** Oracle: every Clip's parts outside the removed intervals, moved earlier. */
function expectedPieces(track: TrackV1, removed: readonly TimeRange[]): Piece[] {
  if (!track.rippleEnabled) {
    return track.clips.map((item) => [
      item.assetId,
      item.timelineStartUs,
      item.timelineDurationUs,
      item.sourceStartUs,
    ]);
  }
  const pieces: Piece[] = [];
  for (const item of track.clips) {
    let keep: TimeRange[] = [
      { startUs: item.timelineStartUs, endUs: item.timelineStartUs + item.timelineDurationUs },
    ];
    for (const cut of removed) {
      keep = keep.flatMap((part) => {
        if (cut.endUs <= part.startUs || cut.startUs >= part.endUs) return [part];
        return [
          ...(part.startUs < cut.startUs ? [{ startUs: part.startUs, endUs: cut.startUs }] : []),
          ...(cut.endUs < part.endUs ? [{ startUs: cut.endUs, endUs: part.endUs }] : []),
        ];
      });
    }
    for (const part of keep) {
      const startUs = part.startUs - removedBefore(removed, part.startUs);
      // Every Clip, including generated Captions, keeps its source aligned with its time.
      const sourceStartUs = item.sourceStartUs + (part.startUs - item.timelineStartUs);
      pieces.push([item.assetId, startUs, part.endUs - part.startUs, sourceStartUs]);
    }
  }
  return pieces;
}

function actualPieces(track: TrackV1): Piece[] {
  return track.clips.map((item) => [
    item.assetId,
    item.timelineStartUs,
    item.timelineDurationUs,
    item.sourceStartUs,
  ]);
}

const byPosition = (a: Piece, b: Piece) =>
  a[1] - b[1] || a[2] - b[2] || String(a[0]).localeCompare(String(b[0])) || a[3] - b[3];

describe("Design Property 3: Transcript Range Mapping and Ripple Removal", () => {
  it(
    "maps a transcript range without mutation and removes exactly that interval, closing the gap",
    () => {
      fc.assert(
        fc.property(scenarioArbitrary, (scenario) => {
          const snapshot = buildSnapshot(scenario);
          const before = structuredClone(snapshot);
          const sourceRange = sourceRangeOf(scenario);
          const expected = expectedIntervals(snapshot, sourceRange);

          const result = proposeTranscriptRemoval(snapshot, "lecture", sourceRange);
          // Proposing never mutates.
          expect(snapshot).toEqual(before);
          if (expected.length === 0) {
            expect(result).toEqual({
              ok: false,
              reason: "The selected words are not on the timeline.",
            });
            return;
          }
          if (!result.ok) throw new Error(`Unexpected refusal: ${result.reason}`);
          expect(result.proposal.ranges).toEqual(expected);
          const removedUs = expected.reduce(
            (total, range) => total + range.endUs - range.startUs,
            0,
          );
          expect(result.proposal.removedDurationUs).toBe(removedUs);

          // Approval: the proposed commands, in order.
          const after = result.proposal.commands.reduce(reduceEditCommand, snapshot);
          const original = snapshot.variants["main"];
          const edited = after.variants["main"];
          if (original === undefined || edited === undefined) throw new Error("Variant missing");
          for (const track of original.tracks) {
            const editedTrack = edited.tracks.find((candidate) => candidate.id === track.id);
            if (editedTrack === undefined) throw new Error(`Track ${track.id} missing`);
            expect([track.id, actualPieces(editedTrack).sort(byPosition)]).toEqual([
              track.id,
              expectedPieces(track, expected).sort(byPosition),
            ]);
          }
          // Nothing of the lecture inside the range remains on the Timeline.
          const remaining = expectedIntervals(after, sourceRange);
          expect(remaining).toEqual([]);
          // Source Assets and transcripts are untouched. The Timeline ends at its last Clip
          // and never grows.
          expect(after.assets).toEqual(snapshot.assets);
          expect(after.transcripts).toEqual(snapshot.transcripts);
          const lastEndUs = Math.max(
            0,
            ...edited.tracks.flatMap((track) =>
              track.clips.map((item) => item.timelineStartUs + item.timelineDurationUs),
            ),
          );
          expect(edited.durationUs).toBe(lastEndUs);
          expect(edited.durationUs).toBeLessThanOrEqual(original.durationUs);
        }),
        { numRuns: 250 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
