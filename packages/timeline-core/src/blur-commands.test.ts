import type { ClipV1, EditCommandV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { describe, expect, it } from "vitest";

import { reduceEditCommand, validateEditCommand } from "./command-reducer.js";
import { validateProject } from "./domain-models.js";

const S = 1_000_000;

function project(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("blur");
  builder.withTrack("graphic", { id: "g" });
  for (const [id, start] of [
    ["a", 0],
    ["b", 2 * S],
  ] as const) {
    builder.withClip("g", null, {
      id,
      timelineStartUs: start,
      timelineDurationUs: 2 * S,
      generatedContent: {
        type: "blur",
        shape: "rectangle",
        region: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 },
        strengthPx: 20,
      },
    } as Partial<ClipV1>);
  }
  return builder.build();
}

const errorsOf = (snapshot: ProjectSnapshotV1, command: EditCommandV1) => {
  const result = validateEditCommand(snapshot, command);
  return result.valid ? [] : result.errors;
};

describe("blur clips", () => {
  it("are valid overlays, and update_blur changes shape, area, and strength", () => {
    const snapshot = project();
    expect(validateProject(snapshot).success).toBe(true);
    const after = reduceEditCommand(snapshot, {
      type: "update_blur",
      variantId: snapshot.activeVariantId,
      trackId: "g",
      clipId: "a",
      shape: "ellipse",
      region: { x: 0.4, y: 0.3, width: 0.25, height: 0.4 },
      strengthPx: 50,
    });
    expect(after.variants[after.activeVariantId]?.tracks[0]?.clips[0]?.generatedContent).toEqual({
      type: "blur",
      shape: "ellipse",
      region: { x: 0.4, y: 0.3, width: 0.25, height: 0.4 },
      strengthPx: 50,
    });
  });

  it("take no Transitions, and applying Transitions to the track skips them", () => {
    const snapshot = project();
    expect(
      errorsOf(snapshot, {
        type: "set_transition",
        variantId: snapshot.activeVariantId,
        trackId: "g",
        transition: {
          id: "t",
          kind: "dissolve",
          fromClipId: "a",
          toClipId: "b",
          durationUs: 500_000,
          easing: "linear",
          audioCrossfade: false,
        },
      }),
    ).toContain("A blur cannot have a Transition");
    expect(
      errorsOf(snapshot, {
        type: "update_blur",
        variantId: snapshot.activeVariantId,
        trackId: "g",
        clipId: "nope",
        shape: "rectangle",
        region: { x: 0, y: 0, width: 0.5, height: 0.5 },
        strengthPx: 10,
      }),
    ).toContain("Unknown clip nope");
  });
});
