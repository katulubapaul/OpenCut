import type { EditCommandV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { reduceEditCommand, validateProject } from "@opencut/timeline-core";
import { describe, expect, it } from "vitest";

import {
  buildAddAsset,
  buildAddAssetCommands,
  buildAddSlidesCommands,
  buildDelete,
  buildDuplicate,
  buildMove,
  buildSplit,
  buildTrim,
  locateClip,
  activeVariantOf,
  MIN_CLIP_DURATION_US,
  splitTargets,
  type EditBuildResult,
} from "./timeline-edits.js";

/**
 * A 10 s video asset with one Clip using source 2 s to 6 s at Timeline 1 s to 5 s, an
 * audio asset, and video, audio, and caption Tracks.
 */
function fixture(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("timeline-edits");
  const video = builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "video-asset",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 10_000_000 },
  });
  builder.withAsset(MEDIA_FIXTURES.spokenAudio, { id: "audio-asset" });
  builder.withAsset(MEDIA_FIXTURES.unsupportedDocument, { id: "doc-asset", kind: "document" });
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "gone-asset", availability: "missing" });
  builder.withTrack("video", { id: "video-1" });
  builder.withTrack("audio", { id: "audio-1" });
  builder.withTrack("caption", { id: "caption-1" });
  builder.withClip("video-1", video.id, {
    id: "clip-a",
    timelineStartUs: 1_000_000,
    timelineDurationUs: 4_000_000,
    sourceStartUs: 2_000_000,
    sourceDurationUs: 4_000_000,
  });
  return builder.build();
}

const ref = { trackId: "video-1", clipId: "clip-a" };

function command(result: EditBuildResult) {
  if (!result.ok) throw new Error(`Expected a command, got: ${result.reason}`);
  return result.command;
}

function clipAfter(snapshot: ProjectSnapshotV1, result: EditBuildResult, clipId = "clip-a") {
  const next = reduceEditCommand(snapshot, command(result));
  const variant = activeVariantOf(next);
  const track = variant?.tracks.find((item) => item.clips.some((clip) => clip.id === clipId));
  return locateClip(variant, { trackId: track?.id ?? "", clipId })?.clip;
}

describe("buildAddAsset", () => {
  it("adds a video at the playhead on the first video track, spanning the asset", () => {
    const snapshot = fixture();
    expect(command(buildAddAsset(snapshot, "video-asset", 7_500_000.4, "new"))).toMatchObject({
      type: "add_clip",
      trackId: "video-1",
      clip: {
        id: "new",
        assetId: "video-asset",
        timelineStartUs: 7_500_000,
        timelineDurationUs: 10_000_000,
        sourceStartUs: 0,
        sourceDurationUs: 10_000_000,
      },
    });
  });

  it("puts audio on an audio track", () => {
    expect(command(buildAddAsset(fixture(), "audio-asset", 0, "new"))).toMatchObject({
      trackId: "audio-1",
    });
  });

  it("explains why an asset cannot be added", () => {
    const snapshot = fixture();
    expect(buildAddAsset(snapshot, "doc-asset", 0, "new")).toEqual({
      ok: false,
      reason: "A document without a duration cannot be added to the timeline.",
    });
    expect(buildAddAsset(snapshot, "gone-asset", 0, "new")).toMatchObject({ ok: false });
    expect(buildAddAsset(snapshot, "nope", 0, "new")).toMatchObject({ ok: false });
    // Clip IDs must be unique, as the service requires.
    expect(buildAddAsset(snapshot, "video-asset", 0, "clip-a")).toMatchObject({ ok: false });
  });
});

describe("buildTrim", () => {
  it("holds a still picture for longer than its 5 s probe, at either edge", () => {
    const builder = new ProjectBuilder("still");
    builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "slide" });
    builder.withTrack("video", { id: "video-1" });
    builder.withClip("video-1", "slide", {
      id: "s",
      timelineStartUs: 10_000_000,
      timelineDurationUs: 5_000_000,
      sourceStartUs: 0,
      sourceDurationUs: 5_000_000,
    });
    const snapshot = builder.build();
    const still = { trackId: "video-1", clipId: "s" };
    expect(MEDIA_FIXTURES.youtubeImage.expectedProbe.durationUs).toBeLessThanOrEqual(5_000_000);
    expect(clipAfter(snapshot, buildTrim(snapshot, still, "end", 75_000_000), "s")).toMatchObject({
      timelineDurationUs: 65_000_000,
      sourceStartUs: 0,
      sourceDurationUs: 65_000_000,
    });
    expect(clipAfter(snapshot, buildTrim(snapshot, still, "start", 2_000_000), "s")).toMatchObject({
      timelineStartUs: 2_000_000,
      timelineDurationUs: 13_000_000,
      sourceStartUs: 0,
      sourceDurationUs: 13_000_000,
    });
  });

  it("trims the start later and moves the source start with it", () => {
    const snapshot = fixture();
    expect(clipAfter(snapshot, buildTrim(snapshot, ref, "start", 2_000_000))).toMatchObject({
      timelineStartUs: 2_000_000,
      timelineDurationUs: 3_000_000,
      sourceStartUs: 3_000_000,
      sourceDurationUs: 3_000_000,
    });
  });

  it("extends the start no earlier than the source allows", () => {
    // Source starts at 2 s, but the Timeline cannot go below 0, so 1 s is the limit.
    const snapshot = fixture();
    expect(clipAfter(snapshot, buildTrim(snapshot, ref, "start", -5_000_000))).toMatchObject({
      timelineStartUs: 0,
      timelineDurationUs: 5_000_000,
      sourceStartUs: 1_000_000,
      sourceDurationUs: 5_000_000,
    });
  });

  it("extends the end no further than the source asset", () => {
    const snapshot = fixture();
    // Source has 8 s left after 2 s, so the Clip can end at 1 s + 8 s.
    expect(clipAfter(snapshot, buildTrim(snapshot, ref, "end", 60_000_000))).toMatchObject({
      timelineStartUs: 1_000_000,
      timelineDurationUs: 8_000_000,
      sourceStartUs: 2_000_000,
      sourceDurationUs: 8_000_000,
    });
  });

  it("keeps at least one frame", () => {
    const snapshot = fixture();
    expect(clipAfter(snapshot, buildTrim(snapshot, ref, "end", 0))).toMatchObject({
      timelineDurationUs: MIN_CLIP_DURATION_US,
      sourceDurationUs: MIN_CLIP_DURATION_US,
    });
    expect(clipAfter(snapshot, buildTrim(snapshot, ref, "start", 99_000_000))).toMatchObject({
      timelineStartUs: 5_000_000 - MIN_CLIP_DURATION_US,
      timelineDurationUs: MIN_CLIP_DURATION_US,
    });
  });

  it("rejects a trim that changes nothing", () => {
    expect(buildTrim(fixture(), ref, "end", 5_000_000)).toMatchObject({ ok: false });
  });
});

describe("split, move, duplicate, and delete", () => {
  it("splits inside a clip only", () => {
    const snapshot = fixture();
    expect(command(buildSplit(snapshot, ref, 3_000_000, "right"))).toMatchObject({
      type: "split_clip",
      splitAtUs: 3_000_000,
      rightClipId: "right",
    });
    expect(buildSplit(snapshot, ref, 1_000_000, "right")).toMatchObject({ ok: false });
    expect(buildSplit(snapshot, ref, 5_000_000, "right")).toMatchObject({ ok: false });
  });

  it("picks selected clips under the playhead, or else all clips under it", () => {
    const snapshot = reduceEditCommand(fixture(), command(buildDuplicate(fixture(), ref, "copy")));
    const copy = { trackId: "video-1", clipId: "copy" };
    // The copy spans 5 s to 9 s; at 6 s only it is under the playhead.
    expect(splitTargets(snapshot, [], 2_000_000)).toEqual([ref]);
    expect(splitTargets(snapshot, [copy], 6_000_000)).toEqual([copy]);
    // The selected copy is not under 2 s, so every clip under the playhead is split.
    expect(splitTargets(snapshot, [copy], 2_000_000)).toEqual([ref]);
    expect(splitTargets(snapshot, [ref, copy], 6_000_000)).toEqual([copy]);
    expect(splitTargets(snapshot, [], 1_000_000)).toEqual([]);
  });

  it("moves within a track and to compatible tracks only", () => {
    const snapshot = fixture();
    expect(clipAfter(snapshot, buildMove(snapshot, ref, "video-1", 4_200_000.6))).toMatchObject({
      timelineStartUs: 4_200_001,
    });
    // A video asset may also play on an audio Track, but never on a caption Track.
    expect(buildMove(snapshot, ref, "audio-1", 0)).toMatchObject({ ok: true });
    expect(buildMove(snapshot, ref, "caption-1", 0)).toMatchObject({ ok: false });
    expect(buildMove(snapshot, ref, "video-1", 1_000_000)).toMatchObject({ ok: false });
    expect(command(buildMove(snapshot, ref, "video-1", -3))).toMatchObject({ timelineStartUs: 0 });
  });

  it("duplicates directly after the original", () => {
    const snapshot = fixture();
    expect(clipAfter(snapshot, buildDuplicate(snapshot, ref, "copy"), "copy")).toMatchObject({
      id: "copy",
      timelineStartUs: 5_000_000,
      timelineDurationUs: 4_000_000,
      sourceStartUs: 2_000_000,
    });
  });

  it("deletes existing clips only", () => {
    const snapshot = fixture();
    expect(command(buildDelete(snapshot, ref))).toMatchObject({ type: "delete_clip" });
    expect(buildDelete(snapshot, { trackId: "video-1", clipId: "nope" })).toMatchObject({
      ok: false,
    });
  });

  it("never changes the source asset", () => {
    const snapshot = fixture();
    const before = structuredClone(snapshot.assets);
    const results = [
      buildTrim(snapshot, ref, "start", 2_500_000),
      buildSplit(snapshot, ref, 2_000_000, "right"),
      buildMove(snapshot, ref, "video-1", 9_000_000),
      buildDuplicate(snapshot, ref, "copy"),
    ];
    for (const result of results) {
      expect(reduceEditCommand(snapshot, command(result)).assets).toEqual(before);
    }
  });
});

describe("buildAddSlidesCommands", () => {
  function withSlides(): ProjectSnapshotV1 {
    const builder = new ProjectBuilder("slides");
    const video = builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
      id: "video-asset",
      kind: "video",
      probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 10_000_000 },
    });
    for (const id of ["slide-1", "slide-2", "slide-3"]) {
      builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id });
    }
    builder.withTrack("video", { id: "video-1" });
    builder.withTrack("audio", { id: "audio-1" });
    builder.withClip("video-1", video.id, {
      id: "clip-a",
      timelineStartUs: 0,
      timelineDurationUs: 4_000_000,
      sourceStartUs: 0,
      sourceDurationUs: 4_000_000,
    });
    return builder.build();
  }
  const ids = { clipIds: ["c1", "c2", "c3"], trackId: "new-track" };

  function apply(snapshot: ProjectSnapshotV1, commands: readonly EditCommandV1[]) {
    return commands.reduce((current, next) => reduceEditCommand(current, next), snapshot);
  }

  it("places the slides one after another on a free video track", () => {
    const snapshot = withSlides();
    const result = buildAddSlidesCommands(
      snapshot,
      ["slide-1", "slide-2", "slide-3"],
      4_000_000,
      3_000_000,
      ids,
    );
    if (!result.ok) throw new Error(result.reason);
    expect(result.trackId).toBe("video-1");
    expect(result.endUs).toBe(13_000_000);
    const track = activeVariantOf(apply(snapshot, result.commands))?.tracks.find(
      (item) => item.id === "video-1",
    );
    expect(
      track?.clips
        .filter((clip) => clip.id !== "clip-a")
        .map((clip) => [clip.assetId, clip.timelineStartUs, clip.timelineDurationUs]),
    ).toEqual([
      ["slide-1", 4_000_000, 3_000_000],
      ["slide-2", 7_000_000, 3_000_000],
      ["slide-3", 10_000_000, 3_000_000],
    ]);
  });

  it("adds a video track above the others when the slides would cover a clip", () => {
    const snapshot = withSlides();
    const result = buildAddSlidesCommands(
      snapshot,
      ["slide-1", "slide-2"],
      1_000_000,
      5_000_000,
      ids,
    );
    if (!result.ok) throw new Error(result.reason);
    expect(result.trackId).toBe("new-track");
    expect(result.commands[0]).toMatchObject({
      type: "add_track",
      track: { id: "new-track", kind: "video", order: 2 },
    });
    const next = apply(snapshot, result.commands);
    const track = activeVariantOf(next)?.tracks.find((item) => item.id === "new-track");
    expect(track?.clips.map((clip) => clip.timelineStartUs)).toEqual([1_000_000, 6_000_000]);
  });

  it("holds slides longer than a picture's 5 s probe", () => {
    const snapshot = withSlides();
    const result = buildAddSlidesCommands(
      snapshot,
      ["slide-1", "slide-2"],
      4_000_000,
      30_000_000,
      ids,
    );
    if (!result.ok) throw new Error(result.reason);
    const next = apply(snapshot, result.commands);
    expect(validateProject(next).success).toBe(true);
    expect(result.endUs).toBe(64_000_000);
  });

  it("refuses anything that is not a picture", () => {
    const snapshot = withSlides();
    expect(buildAddSlidesCommands(snapshot, ["video-asset"], 0, 5_000_000, ids)).toMatchObject({
      ok: false,
    });
    expect(buildAddSlidesCommands(snapshot, ["nope"], 0, 5_000_000, ids)).toMatchObject({
      ok: false,
    });
    expect(buildAddSlidesCommands(snapshot, [], 0, 5_000_000, ids)).toMatchObject({ ok: false });
  });
});

describe("buildAddAssetCommands", () => {
  it("puts a video over another on a new video track, not on an audio track", () => {
    const snapshot = fixture();
    const result = buildAddAssetCommands(snapshot, "video-asset", 2_000_000, {
      clipId: "over",
      trackId: "video-2",
    });
    if (!result.ok) throw new Error(result.reason);
    expect(result.trackId).toBe("video-2");
    expect(result.commands.map((command) => command.type)).toEqual(["add_track", "add_clip"]);
    expect(result.commands[0]).toMatchObject({ track: { kind: "video", order: 3 } });
    const next = result.commands.reduce(
      (current, command) => reduceEditCommand(current, command),
      snapshot,
    );
    expect(
      locateClip(activeVariantOf(next), { trackId: "video-2", clipId: "over" })?.clip,
    ).toMatchObject({
      timelineStartUs: 2_000_000,
      gain: 1,
    });
    // Where the video track is free, it goes there as before.
    const free = buildAddAssetCommands(snapshot, "video-asset", 6_000_000, {
      clipId: "c",
      trackId: "t",
    });
    expect(free).toMatchObject({ ok: true, trackId: "video-1" });
  });
});
