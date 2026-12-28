import type { ClipV1, ProjectSnapshotV1, TranscriptV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { describe, expect, it } from "vitest";

import { reduceEditCommand } from "./command-reducer.js";
import {
  findSourceRangeOnTimeline,
  mergeTimeRanges,
  proposeTranscriptRemoval,
  sourceTimeAtTimeline,
  wordAtSourceTime,
  wordsSourceRange,
} from "./transcript-mapping.js";

/**
 * A 10 s lecture used twice on Video 1: source 0-4 s at 0-4 s and source 6-9 s at 5-8 s.
 * Its audio is also on Audio 1 at the same positions. A caption spans 3-6 s.
 */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("mapping");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 10_000_000 },
  });
  builder.withTrack("video", { id: "video" });
  builder.withTrack("audio", { id: "audio" });
  builder.withTrack("caption", { id: "captions" });
  const use = (
    track: string,
    id: string,
    timelineStartUs: number,
    sourceStartUs: number,
    durationUs: number,
  ) =>
    builder.withClip(track, "lecture", {
      id,
      timelineStartUs,
      timelineDurationUs: durationUs,
      sourceStartUs,
      sourceDurationUs: durationUs,
    });
  use("video", "v1", 0, 0, 4_000_000);
  use("video", "v2", 5_000_000, 6_000_000, 3_000_000);
  use("audio", "a1", 0, 0, 4_000_000);
  use("audio", "a2", 5_000_000, 6_000_000, 3_000_000);
  builder.withClip("captions", null, {
    id: "cap",
    timelineStartUs: 3_000_000,
    timelineDurationUs: 3_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 3_000_000,
    generatedContent: {
      type: "caption",
      text: "Caption",
      style: {
        fontFamily: "sans-serif",
        fontSizePx: 40,
        color: "#fff",
        backgroundColor: null,
        align: "center",
      },
    },
  });
  return builder.build();
}

function clips(
  snapshot: ProjectSnapshotV1,
  trackId: string,
): Pick<ClipV1, "id" | "timelineStartUs" | "timelineDurationUs" | "sourceStartUs">[] {
  const track = snapshot.variants[snapshot.activeVariantId]?.tracks.find(
    (item) => item.id === trackId,
  );
  return (track?.clips ?? [])
    .map(({ id, timelineStartUs, timelineDurationUs, sourceStartUs }) => ({
      id,
      timelineStartUs,
      timelineDurationUs,
      sourceStartUs,
    }))
    .sort((a, b) => a.timelineStartUs - b.timelineStartUs);
}

describe("transcript mapping", () => {
  it("finds every place a source range appears", () => {
    const snapshot = lesson();
    expect(
      findSourceRangeOnTimeline(snapshot, "lecture", { startUs: 3_000_000, endUs: 7_000_000 }).map(
        (item) => [item.clipId, item.range.startUs, item.range.endUs],
      ),
    ).toEqual([
      ["v1", 3_000_000, 4_000_000],
      ["a1", 3_000_000, 4_000_000],
      ["v2", 5_000_000, 6_000_000],
      ["a2", 5_000_000, 6_000_000],
    ]);
    // Source 4-6 s was cut from the timeline.
    expect(
      findSourceRangeOnTimeline(snapshot, "lecture", { startUs: 4_200_000, endUs: 5_800_000 }),
    ).toEqual([]);
    expect(
      mergeTimeRanges([
        { startUs: 5, endUs: 9 },
        { startUs: 0, endUs: 5 },
        { startUs: 20, endUs: 30 },
      ]),
    ).toEqual([
      { startUs: 0, endUs: 9 },
      { startUs: 20, endUs: 30 },
    ]);
  });

  it("proposes removal without changing the project, then removes exactly that and closes the gap", () => {
    const snapshot = lesson();
    const frozen = structuredClone(snapshot);
    const result = proposeTranscriptRemoval(snapshot, "lecture", {
      startUs: 3_000_000,
      endUs: 7_000_000,
    });
    if (!result.ok) throw new Error(result.reason);
    expect(snapshot).toEqual(frozen);
    expect(result.proposal.ranges).toEqual([
      { startUs: 3_000_000, endUs: 4_000_000 },
      { startUs: 5_000_000, endUs: 6_000_000 },
    ]);
    expect(result.proposal.removedDurationUs).toBe(2_000_000);
    // Later ranges first, so earlier ranges are still where they were.
    expect(
      result.proposal.commands.map(
        (command) => command.type === "remove_timeline_range" && command.range.startUs,
      ),
    ).toEqual([5_000_000, 3_000_000]);

    const after = result.proposal.commands.reduce(reduceEditCommand, snapshot);
    expect(clips(after, "video")).toEqual([
      { id: "v1", timelineStartUs: 0, timelineDurationUs: 3_000_000, sourceStartUs: 0 },
      {
        id: "v2",
        timelineStartUs: 4_000_000,
        timelineDurationUs: 2_000_000,
        sourceStartUs: 7_000_000,
      },
    ]);
    expect(clips(after, "audio")).toEqual([
      { id: "a1", timelineStartUs: 0, timelineDurationUs: 3_000_000, sourceStartUs: 0 },
      {
        id: "a2",
        timelineStartUs: 4_000_000,
        timelineDurationUs: 2_000_000,
        sourceStartUs: 7_000_000,
      },
    ]);
    // The caption overlapping both ranges keeps only its unremoved parts.
    expect(
      clips(after, "captions").map((clip) => [clip.timelineStartUs, clip.timelineDurationUs]),
    ).toEqual([[3_000_000, 1_000_000]]);
    expect(after.variants[after.activeVariantId]?.durationUs).toBe(6_000_000);
    expect(after.assets).toEqual(snapshot.assets);
  });

  it("explains when nothing can be removed", () => {
    expect(
      proposeTranscriptRemoval(lesson(), "lecture", { startUs: 4_100_000, endUs: 5_900_000 }),
    ).toEqual({ ok: false, reason: "The selected words are not on the timeline." });
    expect(proposeTranscriptRemoval(lesson(), "lecture", { startUs: 2, endUs: 2 })).toMatchObject({
      ok: false,
    });
  });

  it("maps the playhead back to source time and the word under it", () => {
    const snapshot = lesson();
    expect(sourceTimeAtTimeline(snapshot, "lecture", 5_500_000)).toBe(6_500_000);
    expect(sourceTimeAtTimeline(snapshot, "lecture", 4_500_000)).toBeNull();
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
          text: "one two",
          startUs: 6_000_000,
          endUs: 7_000_000,
          words: [
            { id: "w1", text: "one", startUs: 6_000_000, endUs: 6_400_000, confidence: null },
            { id: "w2", text: "two", startUs: 6_500_000, endUs: 7_000_000, confidence: null },
          ],
        },
      ],
    };
    expect(wordAtSourceTime(transcript, 6_500_000)?.id).toBe("w2");
    expect(wordAtSourceTime(transcript, 6_450_000)).toBeNull();
    expect(wordsSourceRange(transcript.segments[0]?.words ?? [])).toEqual({
      startUs: 6_000_000,
      endUs: 7_000_000,
    });
    expect(wordsSourceRange([])).toBeNull();
  });
});
