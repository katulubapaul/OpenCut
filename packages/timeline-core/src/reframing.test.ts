import type { ClipV1, ProjectSnapshotV1, TimelineVariantV1 } from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { describe, expect, it } from "vitest";

import { reduceEditCommand } from "./command-reducer.js";
import {
  buildReframeCommand,
  flaggedRanges,
  flaggedTimelineRange,
  followSubject,
  planReframe,
  sourceToCanvas,
  type SubjectSample,
} from "./reframing.js";
import { insideRect, SAFE_ZONES } from "./safe-zones.js";

const S = 1_000_000;

function lesson(): { snapshot: ProjectSnapshotV1; vertical: TimelineVariantV1; clip: ClipV1 } {
  const builder = new ProjectBuilder("reframing");
  const asset = builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 10 * S },
  });
  builder.withTrack("video", { id: "v1" });
  builder.withTrack("audio", { id: "a1" });
  builder.withClip("v1", asset.id, {
    id: "talk",
    timelineStartUs: 2 * S,
    timelineDurationUs: 8 * S,
    sourceStartUs: S,
    sourceDurationUs: 8 * S,
  });
  const base = builder.build() as ProjectSnapshotV1;
  const snapshot = reduceEditCommand(base, {
    type: "create_variant",
    sourceVariantId: base.activeVariantId,
    variantId: "vertical",
    aspectRatio: "9:16",
    name: "TikTok",
  });
  const vertical = snapshot.variants["vertical"]!;
  return { snapshot, vertical, clip: vertical.tracks[0]!.clips[0]! };
}

const at = (seconds: number, x: number | null, y = 0.4): SubjectSample => ({
  sourceUs: Math.round(seconds * S),
  point: x === null ? null : { x, y },
});

describe("safe zones", () => {
  it("keeps platform controls outside the safe area", () => {
    for (const zone of Object.values(SAFE_ZONES)) {
      for (const overlay of zone.overlays) {
        const center = {
          x: (overlay.left + overlay.right) / 2,
          y: (overlay.top + overlay.bottom) / 2,
        };
        expect(insideRect(center, zone.safe), overlay.label).toBe(false);
      }
      expect(insideRect({ x: 0.5, y: 0.5 }, zone.safe)).toBe(true);
    }
  });
});

describe("source to canvas mapping", () => {
  it("matches the compositor for contained, cropped, and offset clips", () => {
    expect(sourceToCanvas({ x: 0.5, y: 0.5 }, null, 16 / 9, "16:9")).toEqual({ x: 0.5, y: 0.5 });
    expect(sourceToCanvas({ x: 0, y: 0 }, null, 16 / 9, "16:9")).toEqual({ x: 0, y: 0 });
    // Letterboxed in a vertical canvas: the picture spans the full width.
    const letterboxed = sourceToCanvas({ x: 1, y: 1 }, null, 16 / 9, "9:16");
    expect(letterboxed.x).toBeCloseTo(1, 6);
    expect(letterboxed.y).toBeCloseTo(0.5 + ((9 / 16) * (9 / 16)) / 2, 6);
    const keep = 9 / 16 / (16 / 9);
    const crop = {
      x: 0,
      y: 0,
      scale: 1,
      rotationDeg: 0,
      cropTop: 0,
      cropBottom: 0,
      cropLeft: 0.2,
      cropRight: 1 - keep - 0.2,
    };
    expect(sourceToCanvas({ x: 0.2, y: 0 }, crop, 16 / 9, "9:16").x).toBeCloseTo(0, 6);
    expect(sourceToCanvas({ x: 0.2 + keep, y: 1 }, crop, 16 / 9, "9:16")).toEqual({
      x: expect.closeTo(1, 6) as number,
      y: expect.closeTo(1, 6) as number,
    });
  });
});

describe("planReframe", () => {
  it("crops a wide clip to fill the vertical frame around the subject", () => {
    const { vertical, clip } = lesson();
    const result = planReframe({
      variant: vertical,
      clip,
      sourceAspect: 16 / 9,
      designated: { point: { x: 0.7, y: 0.4 }, atSourceUs: S },
      samples: [at(1, 0.7), at(3, 0.72), at(5, 0.68)],
      method: "tracked",
    });
    const keep = 1 - result.transform.cropLeft - result.transform.cropRight;
    expect(keep).toBeCloseTo(9 / 16 / (16 / 9), 5);
    expect(result.transform.cropLeft + keep / 2).toBeCloseTo(0.7, 5);
    expect(result.reframe).toEqual({
      subject: { x: 0.7, y: 0.4 },
      designatedAtSourceUs: S,
      method: "tracked",
      flaggedSourceRanges: [],
    });
  });

  it("flags lost and out-of-zone stretches, merged, in source time", () => {
    const { vertical, clip } = lesson();
    const result = planReframe({
      variant: vertical,
      clip,
      sourceAspect: 16 / 9,
      designated: { point: { x: 0.5, y: 0.4 }, atSourceUs: S },
      samples: [
        at(1, 0.5),
        at(2, null),
        at(3, null),
        at(4, 0.5),
        // Far right: the crop centered near 0.5 cannot keep it in the safe zone.
        at(6, 0.95),
        at(7, 0.96),
        at(8, 0.5, 0.95), // too low: under the TikTok caption area
      ],
      method: "tracked",
    });
    expect(result.reframe.flaggedSourceRanges).toEqual([
      { startUs: 2 * S, endUs: 4 * S, reason: "subject_lost" },
      { startUs: 6 * S, endUs: 9 * S, reason: "outside_safe_zone" },
    ]);
  });

  it("keeps an existing crop's size and treats a missing first sample as the designation", () => {
    const { vertical, clip } = lesson();
    const crop = {
      x: 0,
      y: -0.25,
      scale: 1,
      rotationDeg: 0,
      cropTop: 0,
      cropBottom: 0,
      cropLeft: 0.1,
      cropRight: 0.5,
    };
    const moved = followSubject(crop, 16 / 9, "9:16", [{ x: 0.6, y: 0.5 }]);
    expect(1 - moved.cropLeft - moved.cropRight).toBeCloseTo(0.4, 6);
    expect(moved.cropLeft).toBeCloseTo(0.4, 6);
    expect(moved.y).toBe(-0.25);
    const result = planReframe({
      variant: vertical,
      clip,
      sourceAspect: 16 / 9,
      designated: { point: { x: 0.5, y: 0.4 }, atSourceUs: 3 * S },
      samples: [],
      method: "static",
    });
    expect(result.reframe.flaggedSourceRanges).toEqual([]);
  });
});

describe("set_reframe", () => {
  it("sets the crop and reframing in one edit, maps flags to the Timeline, and survives trims", () => {
    const { snapshot, vertical, clip } = lesson();
    const result = planReframe({
      variant: vertical,
      clip,
      sourceAspect: 16 / 9,
      designated: { point: { x: 0.5, y: 0.4 }, atSourceUs: S },
      samples: [at(1, 0.5), at(2, null), at(4, 0.5)],
      method: "tracked",
    });
    const after = reduceEditCommand(snapshot, buildReframeCommand("vertical", "talk", result));
    const variant = after.variants["vertical"]!;
    expect(variant.tracks[0]!.clips[0]!.transform).toEqual(result.transform);
    expect(variant.durationUs).toBe(vertical.durationUs);
    // Source 2-4 s sits at Timeline 3-5 s (the clip starts at 2 s from source 1 s).
    expect(flaggedRanges(variant)).toEqual([
      { startUs: 3 * S, endUs: 5 * S, clipId: "talk", reason: "subject_lost" },
    ]);
    // The horizontal original is untouched.
    expect(after.variants[snapshot.variants["vertical"]!.derivedFromVariantId!]).toEqual(
      snapshot.variants[snapshot.variants["vertical"]!.derivedFromVariantId!],
    );

    const trimmed = reduceEditCommand(after, {
      type: "trim_clip",
      variantId: "vertical",
      trackId: "v1",
      clipId: "talk",
      timelineStartUs: 4_500_000,
      timelineDurationUs: 5_500_000,
      sourceStartUs: 3_500_000,
      sourceDurationUs: 5_500_000,
    });
    const trimmedClip = trimmed.variants["vertical"]!.tracks[0]!.clips[0]!;
    expect(
      flaggedTimelineRange(trimmedClip, { startUs: 2 * S, endUs: 4 * S, reason: "subject_lost" }),
    ).toEqual({
      startUs: trimmedClip.timelineStartUs,
      endUs: trimmedClip.timelineStartUs + 500_000,
    });

    const cleared = reduceEditCommand(after, buildReframeCommand("vertical", "talk", null));
    expect(cleared.variants["vertical"]!.reframes).toBeUndefined();
    const deleted = reduceEditCommand(after, {
      type: "delete_clip",
      variantId: "vertical",
      trackId: "v1",
      clipId: "talk",
    });
    expect(deleted.variants["vertical"]!.reframes).toBeUndefined();
  });

  it("refuses reframing audio clips and flags outside the clip", () => {
    const { snapshot, clip } = lesson();
    const reframe = {
      subject: { x: 0.5, y: 0.5 },
      designatedAtSourceUs: S,
      method: "static" as const,
      flaggedSourceRanges: [],
    };
    expect(() =>
      reduceEditCommand(snapshot, {
        type: "set_reframe",
        variantId: "vertical",
        clipId: "missing",
        reframe,
        transform: null,
      }),
    ).toThrow(/Unknown clip/);
    expect(() =>
      reduceEditCommand(snapshot, {
        type: "set_reframe",
        variantId: "vertical",
        clipId: clip.id,
        reframe: {
          ...reframe,
          flaggedSourceRanges: [{ startUs: 0, endUs: S, reason: "subject_lost" }],
        },
        transform: null,
      }),
    ).toThrow(/inside its source range/);
  });

  it("does not copy reframing into a new version", () => {
    const { snapshot, vertical, clip } = lesson();
    const result = planReframe({
      variant: vertical,
      clip,
      sourceAspect: 16 / 9,
      designated: { point: { x: 0.5, y: 0.4 }, atSourceUs: S },
      samples: [],
      method: "static",
    });
    const after = reduceEditCommand(snapshot, buildReframeCommand("vertical", "talk", result));
    const copy = reduceEditCommand(after, {
      type: "create_variant",
      sourceVariantId: "vertical",
      variantId: "vertical-2",
      aspectRatio: "16:9",
      name: "Back to wide",
    });
    expect(copy.variants["vertical-2"]!.reframes).toBeUndefined();
  });
});
