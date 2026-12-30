import type { EditCommandV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { describe, expect, it } from "vitest";

import { reduceEditCommand, validateEditCommand } from "./command-reducer.js";
import { validateProject } from "./domain-models.js";

const S = 1_000_000;

/**
 * Video 1: "a" (0-4 s, source 0-4 s of a 20 s video), "b" (4-6 s), "c" (8-9 s), and a
 * picture "still" (9-10 s). Audio 1: "music" (0-4 s).
 */
function project(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("speed");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 20 * S },
  });
  builder.withAsset(MEDIA_FIXTURES.tiktokImage, { id: "slide" });
  builder.withAsset(MEDIA_FIXTURES.spokenAudio, {
    id: "song",
    probe: { ...MEDIA_FIXTURES.spokenAudio.expectedProbe, durationUs: 20 * S },
  });
  builder.withTrack("video", { id: "v1" });
  builder.withTrack("audio", { id: "a1" });
  const video = (id: string, start: number, duration: number, source: number) =>
    builder.withClip("v1", "lecture", {
      id,
      timelineStartUs: start,
      timelineDurationUs: duration,
      sourceStartUs: source,
      sourceDurationUs: duration,
      gain: 1,
    });
  video("a", 0, 4 * S, 0);
  video("b", 4 * S, 2 * S, 10 * S);
  video("c", 8 * S, S, 15 * S);
  builder.withClip("v1", "slide", {
    id: "still",
    timelineStartUs: 9 * S,
    timelineDurationUs: S,
    sourceStartUs: 0,
    sourceDurationUs: S,
  });
  builder.withClip("a1", "song", {
    id: "music",
    timelineStartUs: 0,
    timelineDurationUs: 4 * S,
    sourceStartUs: 0,
    sourceDurationUs: 4 * S,
    gain: 1,
  });
  return builder.build();
}

function speed(
  snapshot: ProjectSnapshotV1,
  change: Partial<Extract<EditCommandV1, { type: "set_clip_speed" }>>,
): EditCommandV1 {
  return {
    type: "set_clip_speed",
    variantId: snapshot.activeVariantId,
    trackId: "v1",
    clipId: "a",
    speed: 2,
    ripple: true,
    ...change,
  };
}

function clips(snapshot: ProjectSnapshotV1, trackId = "v1") {
  return Object.fromEntries(
    (
      snapshot.variants[snapshot.activeVariantId]?.tracks.find((track) => track.id === trackId)
        ?.clips ?? []
    ).map((clip) => [
      clip.id,
      [clip.timelineStartUs, clip.timelineDurationUs, clip.sourceStartUs, clip.sourceDurationUs],
    ]),
  );
}

function errorsOf(snapshot: ProjectSnapshotV1, command: EditCommandV1): readonly string[] {
  const result = validateEditCommand(snapshot, command);
  return result.valid ? [] : result.errors;
}

describe("set_clip_speed", () => {
  it("plays the same source faster in less time, moving later clips back", () => {
    const after = reduceEditCommand(project(), speed(project(), { speed: 2 }));
    expect(clips(after)).toEqual({
      a: [0, 2 * S, 0, 4 * S],
      b: [2 * S, 2 * S, 10 * S, 2 * S],
      c: [6 * S, S, 15 * S, S],
      still: [7 * S, S, 0, S],
    });
    // Other tracks are not moved.
    expect(clips(after, "a1").music).toEqual([0, 4 * S, 0, 4 * S]);
    expect(validateProject(after).success).toBe(true);
    expect(after.variants[after.activeVariantId]?.durationUs).toBe(8 * S);
  });

  it("slows a clip down and pushes later clips out, and returns to normal exactly", () => {
    const slow = reduceEditCommand(project(), speed(project(), { clipId: "b", speed: 0.25 }));
    expect(clips(slow)).toMatchObject({
      b: [4 * S, 8 * S, 10 * S, 2 * S],
      c: [14 * S, S, 15 * S, S],
    });
    const normal = reduceEditCommand(slow, speed(slow, { clipId: "b", speed: 1 }));
    expect(clips(normal)).toEqual(clips(project()));
  });

  it("without ripple, leaves later clips where they are and refuses to cover one", () => {
    const snapshot = project();
    // "b" ends at 6 s and "c" starts at 8 s: up to 4 s of room at 50%.
    const slower = reduceEditCommand(
      snapshot,
      speed(snapshot, { clipId: "b", speed: 0.5, ripple: false }),
    );
    expect(clips(slower)).toMatchObject({
      b: [4 * S, 4 * S, 10 * S, 2 * S],
      c: [8 * S, S, 15 * S, S],
    });
    expect(
      errorsOf(snapshot, speed(snapshot, { clipId: "b", speed: 0.4, ripple: false })),
    ).toContain("At this speed, clip b would cover the clip after it");
  });

  it("refuses pictures, unknown clips, and speeds outside 25% to 400%", () => {
    const snapshot = project();
    expect(errorsOf(snapshot, speed(snapshot, { clipId: "still" }))).toContain(
      "Clip still is not a video or audio clip, so it has no speed",
    );
    expect(errorsOf(snapshot, speed(snapshot, { clipId: "nope" }))).toContain("Unknown clip nope");
    expect(validateEditCommand(snapshot, speed(snapshot, { speed: 5 })).valid).toBe(false);
    expect(validateEditCommand(snapshot, speed(snapshot, { speed: 0.2 })).valid).toBe(false);
    expect(
      validateEditCommand(snapshot, speed(snapshot, { trackId: "a1", clipId: "music", speed: 4 }))
        .valid,
    ).toBe(true);
  });

  it("keeps fades inside a clip made shorter", () => {
    const faded = reduceEditCommand(project(), {
      type: "set_clip_audio",
      variantId: project().activeVariantId,
      trackId: "a1",
      clipId: "music",
      gain: 1,
      muted: false,
      fadeInUs: 2 * S,
      fadeOutUs: 2 * S,
    });
    const fast = reduceEditCommand(
      faded,
      speed(faded, { trackId: "a1", clipId: "music", speed: 4 }),
    );
    const music = fast.variants[fast.activeVariantId]?.tracks
      .find((track) => track.id === "a1")
      ?.clips.find((clip) => clip.id === "music");
    expect(music).toMatchObject({ timelineDurationUs: S, fadeInUs: 500_000, fadeOutUs: 500_000 });
  });
});
