import type { ClipV1, EditCommandV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { describe, expect, it } from "vitest";

import { reduceEditCommand, validateEditCommand } from "./command-reducer.js";
import { validateProject } from "./domain-models.js";

const S = 1_000_000;

/**
 * Video 1: "shot" (0-4 s, source 2-6 s of a 20 s lecture) and "next" (4-6 s). Audio 1:
 * "music" (0-6 s). A saved frame picture "frame-pic" is in the Project.
 */
function project(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("freeze");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 20 * S },
  });
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "frame-pic" });
  builder.withAsset(MEDIA_FIXTURES.spokenAudio, {
    id: "song",
    probe: { ...MEDIA_FIXTURES.spokenAudio.expectedProbe, durationUs: 20 * S },
  });
  builder.withTrack("video", { id: "v1" });
  builder.withTrack("audio", { id: "a1" });
  builder.withClip("v1", "lecture", {
    id: "shot",
    timelineStartUs: 0,
    timelineDurationUs: 4 * S,
    sourceStartUs: 2 * S,
    sourceDurationUs: 4 * S,
    gain: 1,
    transform: {
      x: 0.1,
      y: 0,
      scale: 1.2,
      rotationDeg: 0,
      cropTop: 0,
      cropRight: 0,
      cropBottom: 0,
      cropLeft: 0,
    },
  });
  builder.withClip("v1", "lecture", {
    id: "next",
    timelineStartUs: 4 * S,
    timelineDurationUs: 2 * S,
    sourceStartUs: 10 * S,
    sourceDurationUs: 2 * S,
    gain: 1,
  });
  builder.withClip("a1", "song", {
    id: "music",
    timelineStartUs: 0,
    timelineDurationUs: 6 * S,
    sourceStartUs: 0,
    sourceDurationUs: 6 * S,
    gain: 1,
  });
  return builder.build();
}

function frame(atUs: number, durationUs = 2 * S): ClipV1 {
  return {
    id: "frozen",
    assetId: "frame-pic",
    timelineStartUs: atUs,
    timelineDurationUs: durationUs,
    sourceStartUs: 0,
    sourceDurationUs: durationUs,
    transform: null,
    gain: null,
    generatedContent: null,
  };
}

function freeze(snapshot: ProjectSnapshotV1, atUs: number, change: Partial<EditCommandV1> = {}) {
  return {
    type: "insert_freeze_frame",
    variantId: snapshot.activeVariantId,
    trackId: "v1",
    clipId: "shot",
    atUs,
    rightClipId: "shot-after",
    frame: frame(atUs),
    ...change,
  } as EditCommandV1;
}

function timing(snapshot: ProjectSnapshotV1, trackId = "v1") {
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

describe("insert_freeze_frame", () => {
  it("splits the clip, holds the frame, and plays the rest after it, in one edit", () => {
    const after = reduceEditCommand(project(), freeze(project(), S));
    expect(timing(after)).toEqual({
      shot: [0, S, 2 * S, S],
      frozen: [S, 2 * S, 0, 2 * S],
      "shot-after": [3 * S, 3 * S, 3 * S, 3 * S],
      next: [6 * S, 2 * S, 10 * S, 2 * S],
    });
    // Music on its own track keeps playing where it was.
    expect(timing(after, "a1").music).toEqual([0, 6 * S, 0, 6 * S]);
    expect(after.variants[after.activeVariantId]?.durationUs).toBe(8 * S);
    expect(validateProject(after).success).toBe(true);
  });

  it("holds the first frame without splitting when the playhead is at the clip's start", () => {
    const after = reduceEditCommand(
      project(),
      freeze(project(), 4 * S, { clipId: "next" } as never),
    );
    expect(timing(after)).toEqual({
      shot: [0, 4 * S, 2 * S, 4 * S],
      frozen: [4 * S, 2 * S, 0, 2 * S],
      next: [6 * S, 2 * S, 10 * S, 2 * S],
    });
  });

  it("refuses freezes outside the clip, too long, without a picture, or with taken ids", () => {
    const snapshot = project();
    expect(errorsOf(snapshot, freeze(snapshot, 5 * S))).toContain(
      "The freeze frame must be held inside clip shot",
    );
    expect(errorsOf(snapshot, freeze(snapshot, S, { frame: frame(S, 6 * S) } as never))).toContain(
      "A freeze frame lasts from 0.1 to 5 seconds",
    );
    expect(
      errorsOf(
        snapshot,
        freeze(snapshot, S, { frame: { ...frame(S), assetId: "lecture" } } as never),
      ),
    ).toContain("The freeze frame must show a picture");
    expect(
      errorsOf(snapshot, freeze(snapshot, S, { frame: { ...frame(S), id: "next" } } as never)),
    ).toContain("Clip id next already exists in variant " + snapshot.activeVariantId);
    expect(
      errorsOf(snapshot, freeze(snapshot, S, { trackId: "a1", clipId: "music" } as never)),
    ).toContain("Clip music is not a video clip on a video track");
  });
});
