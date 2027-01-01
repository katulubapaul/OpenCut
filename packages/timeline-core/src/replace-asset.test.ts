import type { ClipV1, ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { describe, expect, it } from "vitest";

import { reduceEditCommand, validateEditCommand } from "./command-reducer.js";

const S = 1_000_000;

function video(id: string, durationUs: number): Partial<SourceAssetV1> {
  const probe = MEDIA_FIXTURES.youtubeImage.expectedProbe;
  return {
    id,
    kind: "video",
    sourceUri: `file:///media/${id}.mp4`,
    probe: { ...probe, durationUs, streams: [{ ...probe.streams[0]!, kind: "video", durationUs }] },
  };
}

function project(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("replace");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, video("lecture", 10 * S));
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, video("cleaned", 10 * S));
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, video("short", 2 * S));
  builder.withTrack("video", { id: "v" });
  for (const [id, start, from] of [
    ["a", 0, 0],
    ["b", 4 * S, 6 * S],
  ] as const) {
    builder.withClip("v", "lecture", {
      id,
      timelineStartUs: start,
      timelineDurationUs: 3 * S,
      sourceStartUs: from,
      sourceDurationUs: 3 * S,
      gain: 0.8,
    } as Partial<ClipV1>);
  }
  const snapshot = builder.build() as ProjectSnapshotV1;
  snapshot.transcripts["t"] = {
    schemaVersion: 1,
    id: "t",
    assetId: "lecture",
    language: "en",
    status: "completed",
    segments: [],
    failedRanges: [],
  };
  return snapshot;
}

const command = (snapshot: ProjectSnapshotV1, toAssetId: string) => ({
  type: "replace_clip_asset" as const,
  variantId: snapshot.activeVariantId,
  fromAssetId: "lecture",
  toAssetId,
});

describe("replacing a clip's file", () => {
  it("swaps the file of every clip with the same timing, and copies the transcript", () => {
    const snapshot = project();
    const after = reduceEditCommand(snapshot, command(snapshot, "cleaned"));
    const clips = after.variants[after.activeVariantId]!.tracks[0]!.clips;
    expect(
      clips.map((clip) => [clip.assetId, clip.timelineStartUs, clip.sourceStartUs, clip.gain]),
    ).toEqual([
      ["cleaned", 0, 0, 0.8],
      ["cleaned", 4 * S, 6 * S, 0.8],
    ]);
    expect(after.transcripts["t~cleaned"]).toMatchObject({ assetId: "cleaned", language: "en" });
    expect(after.transcripts["t"]).toEqual(snapshot.transcripts["t"]);
    // The original project is unchanged (undo restores it).
    expect(snapshot.variants[snapshot.activeVariantId]!.tracks[0]!.clips[0]!.assetId).toBe(
      "lecture",
    );
  });

  it("refuses a file that is too short, missing, the same, or used by no clip", () => {
    const snapshot = project();
    const errors = (to: string, from = "lecture") => {
      const result = validateEditCommand(snapshot, { ...command(snapshot, to), fromAssetId: from });
      return result.valid ? [] : result.errors;
    };
    expect(errors("short")).toContain("Clip b source range exceeds asset short");
    expect(errors("nope")).toContain("Unknown asset nope");
    expect(errors("lecture")).toContain("The file would replace itself");
    expect(errors("lecture", "cleaned")).toContain("No clip in this version plays asset cleaned");
    expect(errors("cleaned")).toEqual([]);
  });
});
