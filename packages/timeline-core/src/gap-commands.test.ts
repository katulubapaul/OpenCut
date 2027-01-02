import type { ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { describe, expect, it } from "vitest";

import { reduceEditCommand, validateEditCommand } from "./command-reducer.js";
import { validateProject } from "./domain-models.js";

const S = 1_000_000;

/** A lesson at 0-4 s and 4-8 s, a caption at 1-3 s, a title (no ripple) at 2-3 s, a chapter marker at 4 s. */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("gap");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "rec",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 10 * S },
  });
  builder.withTrack("video", { id: "v" });
  builder.withTrack("graphic", { id: "titles", rippleEnabled: false });
  for (const [id, at] of [
    ["a", 0],
    ["b", 4 * S],
  ] as const) {
    builder.withClip("v", "rec", {
      id,
      timelineStartUs: at,
      timelineDurationUs: 4 * S,
      sourceStartUs: at,
      sourceDurationUs: 4 * S,
    });
  }
  builder.withClip("titles", null, {
    id: "t",
    timelineStartUs: 2 * S,
    timelineDurationUs: S,
    generatedContent: { type: "emphasis", label: "Tip" },
  });
  const snapshot = builder.build();
  const variant = snapshot.variants[snapshot.activeVariantId]!;
  return {
    ...snapshot,
    variants: {
      ...snapshot.variants,
      [variant.id]: {
        ...variant,
        markers: [{ id: "m", atUs: 4 * S, label: "Part 2", color: "blue" }],
      },
    },
  };
}

const gap = (snapshot: ProjectSnapshotV1, atUs: number, durationUs: number) => ({
  type: "insert_timeline_gap" as const,
  variantId: snapshot.activeVariantId,
  atUs,
  durationUs,
});

describe("making room on the Timeline", () => {
  it("moves clips and markers from the point on, on every track", () => {
    const snapshot = lesson();
    const after = reduceEditCommand(snapshot, gap(snapshot, 0, 3 * S));
    expect(validateProject(after).success).toBe(true);
    const variant = after.variants[after.activeVariantId]!;
    const starts = variant.tracks.map((track) => track.clips.map((clip) => clip.timelineStartUs));
    // The title is on a track without ripple: it moves too, to stay with the lesson.
    expect(starts).toEqual([[3 * S, 7 * S], [5 * S]]);
    expect(variant.markers).toEqual([{ id: "m", atUs: 7 * S, label: "Part 2", color: "blue" }]);
    expect(variant.durationUs).toBe(11 * S);
    // A title running across a point stops the gap there.
    expect(validateEditCommand(snapshot, gap(snapshot, 2_500_000, S))).toMatchObject({
      valid: false,
    });
    // Between the two clips, only the second moves.
    const between = reduceEditCommand(snapshot, gap(snapshot, 4 * S, S));
    expect(
      between.variants[between.activeVariantId]!.tracks[0]!.clips.map(
        (clip) => clip.timelineStartUs,
      ),
    ).toEqual([0, 5 * S]);
  });

  it("refuses a point inside a clip", () => {
    const snapshot = lesson();
    expect(validateEditCommand(snapshot, gap(snapshot, 2 * S, S))).toMatchObject({
      errors: ["Clip a runs across the gap; split it there first"],
    });
  });
});
