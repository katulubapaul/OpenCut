import type { EditCommandV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { describe, expect, it } from "vitest";

import { reduceEditCommand, validateEditCommand } from "./command-reducer.js";

function project(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("ducking");
  builder.withTrack("video", { id: "v1" });
  builder.withTrack("audio", { id: "music" });
  return builder.build();
}

const set = (snapshot: ProjectSnapshotV1, ids: string[]): EditCommandV1 => ({
  type: "set_ducking",
  variantId: snapshot.activeVariantId,
  ducking: { musicTrackIds: ids, level: 0.25, fadeUs: 300_000 },
});

describe("set_ducking", () => {
  it("turns ducking on for music tracks and off again", () => {
    const on = reduceEditCommand(project(), set(project(), ["music"]));
    expect(on.variants[on.activeVariantId]?.ducking).toEqual({
      musicTrackIds: ["music"],
      level: 0.25,
      fadeUs: 300_000,
    });
    const off = reduceEditCommand(on, {
      type: "set_ducking",
      variantId: on.activeVariantId,
      ducking: null,
    });
    expect(off.variants[off.activeVariantId]).not.toHaveProperty("ducking");
  });

  it("refuses unknown tracks, video tracks, and repeats", () => {
    const snapshot = project();
    const errors = (ids: string[]) => {
      const result = validateEditCommand(snapshot, set(snapshot, ids));
      return result.valid ? [] : result.errors;
    };
    expect(errors(["nope"])).toContain("Unknown track nope");
    expect(errors(["v1"])).toContain("Track v1 is not an audio track");
    expect(errors(["music", "music"])).toContain("Each music track is listed once");
  });
});
