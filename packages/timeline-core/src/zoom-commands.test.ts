import type { ClipV1, EditCommandV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { describe, expect, it } from "vitest";

import { reduceEditCommand, validateEditCommand } from "./command-reducer.js";
import { validateProject } from "./domain-models.js";

const S = 1_000_000;

function project(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("zoom");
  builder.withTrack("graphic", { id: "g" });
  for (const [id, start] of [
    ["a", 0],
    ["b", 2 * S],
  ] as const) {
    builder.withClip("g", null, {
      id,
      timelineStartUs: start,
      timelineDurationUs: 2 * S,
      generatedContent: { type: "zoom", center: { x: 0.5, y: 0.5 }, scale: 2, rampUs: 500_000 },
    } as Partial<ClipV1>);
  }
  return builder.build();
}

const errorsOf = (snapshot: ProjectSnapshotV1, command: EditCommandV1) => {
  const result = validateEditCommand(snapshot, command);
  return result.valid ? [] : result.errors;
};

describe("zoom clips", () => {
  it("are valid overlays, and update_zoom changes the point, scale, and ease", () => {
    const snapshot = project();
    expect(validateProject(snapshot).success).toBe(true);
    const after = reduceEditCommand(snapshot, {
      type: "update_zoom",
      variantId: snapshot.activeVariantId,
      trackId: "g",
      clipId: "a",
      center: { x: 0.2, y: 0.8 },
      scale: 3,
      rampUs: 1_000_000,
    });
    expect(after.variants[after.activeVariantId]?.tracks[0]?.clips[0]?.generatedContent).toEqual({
      type: "zoom",
      center: { x: 0.2, y: 0.8 },
      scale: 3,
      rampUs: 1_000_000,
    });
  });

  it("take no Transitions, refuse other clips, and stay within the limits", () => {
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
    ).toContain("A zoom cannot have a Transition");
    expect(
      errorsOf(snapshot, {
        type: "update_zoom",
        variantId: snapshot.activeVariantId,
        trackId: "g",
        clipId: "nope",
        center: { x: 0.5, y: 0.5 },
        scale: 2,
        rampUs: 0,
      }),
    ).toContain("Unknown clip nope");
    const variant = snapshot.variants[snapshot.activeVariantId]!;
    const tooFar = structuredClone(snapshot);
    tooFar.variants[variant.id]!.tracks[0]!.clips[0]!.generatedContent = {
      type: "zoom",
      center: { x: 0.5, y: 0.5 },
      scale: 8,
      rampUs: 0,
    };
    expect(validateProject(tooFar).success).toBe(false);
  });
});
