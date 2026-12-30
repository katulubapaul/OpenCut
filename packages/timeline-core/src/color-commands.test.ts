import type { EditCommandV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { describe, expect, it } from "vitest";

import { reduceEditCommand, validateEditCommand } from "./command-reducer.js";
import { validateProject } from "./domain-models.js";

function project(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("color");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "pic" });
  builder.withAsset(MEDIA_FIXTURES.spokenAudio, { id: "voice" });
  builder.withTrack("video", { id: "v" });
  builder.withTrack("audio", { id: "a" });
  builder.withClip("v", "pic", { id: "shot", timelineDurationUs: 1_000_000 });
  builder.withClip("a", "voice", { id: "talk", timelineDurationUs: 250_000 });
  return builder.build();
}

const set = (snapshot: ProjectSnapshotV1, change: Partial<EditCommandV1> = {}) =>
  ({
    type: "set_clip_color",
    variantId: snapshot.activeVariantId,
    trackId: "v",
    clipId: "shot",
    color: { brightness: 10, contrast: -20, saturation: 30, temperature: -40 },
    ...change,
  }) as EditCommandV1;

const shot = (snapshot: ProjectSnapshotV1) =>
  snapshot.variants[snapshot.activeVariantId]!.tracks[0]!.clips[0]!;

describe("set_clip_color", () => {
  it("sets a picture's colour correction and removes it again, also when set to neutral", () => {
    const on = reduceEditCommand(project(), set(project()));
    expect(shot(on).color).toEqual({
      brightness: 10,
      contrast: -20,
      saturation: 30,
      temperature: -40,
    });
    expect(validateProject(on).success).toBe(true);
    expect(shot(reduceEditCommand(on, set(on, { color: null } as never)))).not.toHaveProperty(
      "color",
    );
    const neutral = { brightness: 0, contrast: 0, saturation: 0, temperature: 0 };
    expect(shot(reduceEditCommand(on, set(on, { color: neutral } as never)))).not.toHaveProperty(
      "color",
    );
  });

  it("refuses sound-only clips and values outside -100 to 100", () => {
    const snapshot = project();
    const audio = validateEditCommand(
      snapshot,
      set(snapshot, { trackId: "a", clipId: "talk" } as never),
    );
    expect(audio.valid ? [] : audio.errors).toContain(
      "Clip talk is not a video or picture, so it has no colours to correct",
    );
    const tooMuch = set(snapshot, {
      color: { brightness: 150, contrast: 0, saturation: 0, temperature: 0 },
    } as never);
    expect(validateEditCommand(snapshot, tooMuch).valid).toBe(false);
  });
});
