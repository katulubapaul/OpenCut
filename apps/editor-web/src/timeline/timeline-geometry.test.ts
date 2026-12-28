import type { TimelineVariantV1 } from "@opencut/contracts";
import { describe, expect, it } from "vitest";

import {
  clampZoomIndex,
  orderedTracks,
  pxPerSecondAt,
  pxToUs,
  snapInterval,
  snapPoints,
  snapTime,
  timelineWidthPx,
  usToPx,
  ZOOM_LEVELS_PX_PER_SECOND,
} from "./timeline-geometry.js";

function variant(): TimelineVariantV1 {
  const clip = (id: string, startUs: number, durationUs: number) => ({
    id,
    assetId: "asset",
    timelineStartUs: startUs,
    timelineDurationUs: durationUs,
    sourceStartUs: 0,
    sourceDurationUs: durationUs,
    transform: null,
    gain: 1,
    generatedContent: null,
  });
  return {
    id: "variant",
    derivedFromVariantId: null,
    aspectRatio: "16:9",
    durationUs: 5_000_000,
    safeZonePreset: "youtube",
    tracks: [
      {
        id: "b-audio",
        kind: "audio",
        order: 1,
        rippleEnabled: true,
        clips: [clip("c", 0, 5_000_000)],
      },
      {
        id: "a-video",
        kind: "video",
        order: 0,
        rippleEnabled: true,
        clips: [clip("a", 0, 2_000_000), clip("b", 3_000_000, 1_000_000)],
      },
    ],
  };
}

describe("timeline geometry", () => {
  it("clamps zoom to the defined levels", () => {
    expect(clampZoomIndex(-3)).toBe(0);
    expect(clampZoomIndex(99)).toBe(ZOOM_LEVELS_PX_PER_SECOND.length - 1);
    expect(pxPerSecondAt(3)).toBe(80);
  });

  it("converts between integer microseconds and pixels", () => {
    expect(usToPx(1_500_000, 80)).toBe(120);
    expect(pxToUs(120, 80)).toBe(1_500_000);
    expect(pxToUs(1, 3)).toBe(333_333);
    expect(Number.isInteger(pxToUs(7.3, 80))).toBe(true);
    expect(pxToUs(-40, 80)).toBe(-500_000);
  });

  it("leaves room after the last clip", () => {
    expect(timelineWidthPx(5_000_000, 10)).toBe(150);
  });

  it("orders tracks by their canonical order", () => {
    expect(orderedTracks(variant()).map((track) => track.id)).toEqual(["a-video", "b-audio"]);
  });

  it("collects clip edges, the playhead, and zero, excluding dragged clips", () => {
    expect(snapPoints(variant(), 2_500_000, new Set(["b"]))).toEqual([
      0, 2_000_000, 2_500_000, 5_000_000,
    ]);
  });

  it("snaps to the nearest point inside the threshold only", () => {
    const points = [0, 2_000_000, 2_100_000];
    expect(snapTime(2_060_000, points, 100_000)).toEqual({
      timeUs: 2_100_000,
      snappedTo: 2_100_000,
    });
    expect(snapTime(2_500_000, points, 100_000)).toEqual({ timeUs: 2_500_000, snappedTo: null });
  });

  it("snaps a moved interval by whichever edge is closer", () => {
    // The end (1.95 s + 1 s) is 50 ms from 3 s; the start is 50 ms from 2 s. Start wins ties.
    expect(snapInterval(1_950_000, 1_000_000, [2_000_000, 3_000_000], 100_000).timeUs).toBe(
      2_000_000,
    );
    // Only the end is close: the interval moves so its end lands on the point.
    expect(snapInterval(1_430_000, 1_000_000, [2_500_000], 100_000)).toEqual({
      timeUs: 1_500_000,
      snappedTo: 2_500_000,
    });
    expect(snapInterval(1_000_000, 500_000, [5_000_000], 100_000).snappedTo).toBeNull();
  });
});
