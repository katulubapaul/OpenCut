import type { EditCommandV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { describe, expect, it } from "vitest";

import { reduceEditCommand, validateEditCommand } from "./command-reducer.js";
import { validateProject } from "./domain-models.js";

/**
 * Video Track v1: "lecture" (0-4 s) of a 10 s video with sound. Audio Track a1: "music"
 * (0-4 s). Graphic Track g1: a title (0-2 s).
 */
function project(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("audio-commands");
  const video = MEDIA_FIXTURES.youtubeImage.expectedProbe;
  const sound = MEDIA_FIXTURES.spokenAudio.expectedProbe;
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture-file",
    kind: "video",
    probe: { ...video, durationUs: 10_000_000, streams: [...video.streams, ...sound.streams] },
  });
  builder.withAsset(MEDIA_FIXTURES.spokenAudio, {
    id: "music-file",
    probe: { ...sound, durationUs: 10_000_000 },
  });
  builder.withAsset(MEDIA_FIXTURES.tiktokImage, { id: "slide-file" });
  builder.withTrack("video", { id: "v1" });
  builder.withTrack("audio", { id: "a1" });
  builder.withClip("v1", "lecture-file", {
    id: "lecture",
    timelineStartUs: 0,
    timelineDurationUs: 4_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 4_000_000,
    gain: 1,
  });
  builder.withClip("v1", "slide-file", {
    id: "slide",
    timelineStartUs: 4_000_000,
    timelineDurationUs: 2_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 2_000_000,
    gain: null,
  });
  builder.withClip("a1", "music-file", {
    id: "music",
    timelineStartUs: 0,
    timelineDurationUs: 4_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 4_000_000,
    gain: 1,
  });
  return builder.build();
}

function audio(
  snapshot: ProjectSnapshotV1,
  change: Partial<Extract<EditCommandV1, { type: "set_clip_audio" }>> = {},
): EditCommandV1 {
  return {
    type: "set_clip_audio",
    variantId: snapshot.activeVariantId,
    trackId: "a1",
    clipId: "music",
    gain: 0.5,
    muted: false,
    fadeInUs: 1_000_000,
    fadeOutUs: 500_000,
    ...change,
  };
}

/** The validation errors of a command, empty when it is valid. */
function errorsOf(snapshot: ProjectSnapshotV1, command: EditCommandV1): readonly string[] {
  const result = validateEditCommand(snapshot, command);
  return result.valid ? [] : result.errors;
}

function clipOf(snapshot: ProjectSnapshotV1, trackId: string, clipId: string) {
  return snapshot.variants[snapshot.activeVariantId]?.tracks
    .find((track) => track.id === trackId)
    ?.clips.find((clip) => clip.id === clipId);
}

describe("set_clip_audio", () => {
  it("sets volume, mute, and fades, leaving defaults out", () => {
    const before = project();
    const after = reduceEditCommand(before, audio(before));
    expect(clipOf(after, "a1", "music")).toMatchObject({
      gain: 0.5,
      fadeInUs: 1_000_000,
      fadeOutUs: 500_000,
    });
    expect(clipOf(after, "a1", "music")).not.toHaveProperty("muted");
    expect(validateProject(after).success).toBe(true);

    const muted = reduceEditCommand(
      after,
      audio(after, { muted: true, fadeInUs: 0, fadeOutUs: 0 }),
    );
    const clip = clipOf(muted, "a1", "music");
    expect(clip).toMatchObject({ gain: 0.5, muted: true });
    expect(clip).not.toHaveProperty("fadeInUs");
    expect(clip).not.toHaveProperty("fadeOutUs");
    // Nothing else changes, and the original snapshot is untouched.
    expect(clipOf(before, "a1", "music")).not.toHaveProperty("fadeInUs");
    expect(clipOf(muted, "v1", "lecture")).toEqual(clipOf(before, "v1", "lecture"));
  });

  it("works for the sound of a video clip", () => {
    const before = project();
    const after = reduceEditCommand(before, audio(before, { trackId: "v1", clipId: "lecture" }));
    expect(clipOf(after, "v1", "lecture")?.gain).toBe(0.5);
  });

  it("refuses clips without sound, volumes above 400%, and fades longer than the clip", () => {
    const snapshot = project();
    expect(errorsOf(snapshot, audio(snapshot, { trackId: "v1", clipId: "slide" }))).toContain(
      "Clip slide has no sound",
    );
    expect(
      errorsOf(snapshot, audio(snapshot, { fadeInUs: 3_000_000, fadeOutUs: 1_500_000 })),
    ).toContain("Fades must fit inside the Clip");
    expect(validateEditCommand(snapshot, audio(snapshot, { gain: 4.5 })).valid).toBe(false);
    expect(errorsOf(snapshot, audio(snapshot, { clipId: "nope" }))).toContain("Unknown clip nope");
  });

  it("keeps the fade in on the left piece and the fade out on the right after a split", () => {
    const faded = reduceEditCommand(project(), audio(project()));
    const split = reduceEditCommand(faded, {
      type: "split_clip",
      variantId: faded.activeVariantId,
      trackId: "a1",
      clipId: "music",
      splitAtUs: 2_000_000,
      rightClipId: "music-2",
    });
    expect(clipOf(split, "a1", "music")).toMatchObject({ gain: 0.5, fadeInUs: 1_000_000 });
    expect(clipOf(split, "a1", "music")).not.toHaveProperty("fadeOutUs");
    expect(clipOf(split, "a1", "music-2")).toMatchObject({ gain: 0.5, fadeOutUs: 500_000 });
    expect(clipOf(split, "a1", "music-2")).not.toHaveProperty("fadeInUs");
  });

  it("shortens fades that no longer fit after a trim, keeping their proportions", () => {
    const faded = reduceEditCommand(
      project(),
      audio(project(), { fadeInUs: 2_000_000, fadeOutUs: 2_000_000 }),
    );
    const trimmed = reduceEditCommand(faded, {
      type: "trim_clip",
      variantId: faded.activeVariantId,
      trackId: "a1",
      clipId: "music",
      timelineStartUs: 0,
      timelineDurationUs: 1_000_000,
      sourceStartUs: 0,
      sourceDurationUs: 1_000_000,
    });
    expect(clipOf(trimmed, "a1", "music")).toMatchObject({ fadeInUs: 500_000, fadeOutUs: 500_000 });
  });
});
