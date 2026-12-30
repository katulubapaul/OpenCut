import type { EditCommandV1, MarkerV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { describe, expect, it } from "vitest";

import { reduceEditCommand, validateEditCommand } from "./command-reducer.js";
import { validateProject } from "./domain-models.js";
import { markersOf } from "./marker-commands.js";

const S = 1_000_000;

function project(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("markers");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 20 * S },
  });
  builder.withTrack("video", { id: "v1" });
  for (const [id, start] of [
    ["a", 0],
    ["b", 4 * S],
  ] as const) {
    builder.withClip("v1", "lecture", {
      id,
      timelineStartUs: start,
      timelineDurationUs: 4 * S,
      sourceStartUs: start,
      sourceDurationUs: 4 * S,
      gain: 1,
    });
  }
  return builder.build();
}

const marker = (id: string, atUs: number, label = ""): MarkerV1 => ({
  id,
  atUs,
  label,
  color: "blue",
});

function set(snapshot: ProjectSnapshotV1, value: MarkerV1): EditCommandV1 {
  return { type: "set_marker", variantId: snapshot.activeVariantId, marker: value };
}

const variantOf = (snapshot: ProjectSnapshotV1) => snapshot.variants[snapshot.activeVariantId]!;

describe("markers", () => {
  it("adds markers in time order, renames one, and removes them all again", () => {
    let snapshot = project();
    snapshot = reduceEditCommand(snapshot, set(snapshot, marker("m2", 5 * S, "Halves")));
    snapshot = reduceEditCommand(snapshot, set(snapshot, marker("m1", 0, "Intro")));
    expect(markersOf(variantOf(snapshot)).map((item) => item.id)).toEqual(["m1", "m2"]);
    expect(validateProject(snapshot).success).toBe(true);

    snapshot = reduceEditCommand(
      snapshot,
      set(snapshot, { ...marker("m2", 6 * S, "Quarters"), color: "red" }),
    );
    expect(variantOf(snapshot).markers).toEqual([
      marker("m1", 0, "Intro"),
      { ...marker("m2", 6 * S, "Quarters"), color: "red" },
    ]);

    for (const id of ["m1", "m2"]) {
      snapshot = reduceEditCommand(snapshot, {
        type: "remove_marker",
        variantId: snapshot.activeVariantId,
        markerId: id,
      });
    }
    // Without markers the version is as it was before, so old projects stay unchanged.
    expect(variantOf(snapshot)).not.toHaveProperty("markers");
  });

  it("stays at its time when clips move or change speed", () => {
    let snapshot = reduceEditCommand(project(), set(project(), marker("m", 5 * S)));
    snapshot = reduceEditCommand(snapshot, {
      type: "set_clip_speed",
      variantId: snapshot.activeVariantId,
      trackId: "v1",
      clipId: "a",
      speed: 2,
      ripple: true,
    });
    expect(variantOf(snapshot).markers?.[0]?.atUs).toBe(5 * S);
  });

  it("is copied to a new version and edited there on its own", () => {
    let snapshot = reduceEditCommand(project(), set(project(), marker("m", S, "Intro")));
    const original = snapshot.activeVariantId;
    snapshot = reduceEditCommand(snapshot, {
      type: "create_variant",
      variantId: "vertical",
      sourceVariantId: original,
      name: "Vertical",
      aspectRatio: "9:16",
    });
    snapshot = reduceEditCommand(snapshot, {
      type: "remove_marker",
      variantId: "vertical",
      markerId: "m",
    });
    expect(snapshot.variants.vertical).not.toHaveProperty("markers");
    expect(snapshot.variants[original]?.markers).toEqual([marker("m", S, "Intro")]);
  });

  it("refuses removing an unknown marker and labels over 200 characters", () => {
    const snapshot = project();
    const removal = validateEditCommand(snapshot, {
      type: "remove_marker",
      variantId: snapshot.activeVariantId,
      markerId: "nope",
    });
    expect(removal.valid ? [] : removal.errors).toContain("Unknown marker nope");
    expect(
      validateEditCommand(snapshot, set(snapshot, marker("m", 0, "x".repeat(201)))).valid,
    ).toBe(false);
  });
});
