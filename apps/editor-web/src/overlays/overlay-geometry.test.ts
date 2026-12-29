import type { ClipV1, ProjectSnapshotV1, VisualTransform } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { BASE_TEXT_STYLE } from "@opencut/timeline-core";
import { describe, expect, it } from "vitest";

import {
  boxContains,
  boxOf,
  guidesFor,
  movedTo,
  nudged,
  overlayAt,
  overlayTarget,
  rotatedByDrag,
  scaledByDrag,
  snapBox,
  type OverlayTarget,
} from "./overlay-geometry.js";

const IDENTITY: VisualTransform = {
  x: 0,
  y: 0,
  scale: 1,
  rotationDeg: 0,
  cropTop: 0,
  cropRight: 0,
  cropBottom: 0,
  cropLeft: 0,
};

/** A 320x180 logo and a text clip "Hi" on a graphics Track of a 16:9 version. */
function project(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("overlay-geometry");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "logo" });
  builder.withTrack("graphic", { id: "g" });
  builder.withClip("g", "logo", {
    id: "logo-clip",
    timelineStartUs: 0,
    timelineDurationUs: 1_000_000,
    transform: { ...IDENTITY, x: 0.25, scale: 0.25 },
  });
  builder.withClip("g", null, {
    id: "text",
    timelineStartUs: 0,
    timelineDurationUs: 1_000_000,
    generatedContent: {
      type: "text",
      text: "Hi",
      style: {
        fontFamily: "sans-serif",
        fontSizePx: 40,
        color: "#fff",
        backgroundColor: null,
        align: "center",
      },
      textStyle: { ...BASE_TEXT_STYLE, box: { color: "#000", paddingPx: 10, radiusPx: 0 } },
    },
  } as Partial<ClipV1>);
  return builder.build();
}

const measure = () => ({ width: 200, height: 80 });

function targets(): { logo: OverlayTarget; text: OverlayTarget } {
  const snapshot = project();
  const variant = snapshot.variants[snapshot.activeVariantId]!;
  const logo = overlayTarget(snapshot, variant, { trackId: "g", clipId: "logo-clip" }, measure);
  const text = overlayTarget(snapshot, variant, { trackId: "g", clipId: "text" }, measure);
  if (logo === null || text === null) throw new Error("No targets");
  return { logo, text };
}

describe("overlay geometry", () => {
  it("finds the box of pictures and text as the compositor places them", () => {
    const { logo, text } = targets();
    // The 160x90 fixture picture fills the 1920x1080 canvas, at a quarter size.
    expect(boxOf(logo)).toEqual({
      centerX: 960 + 480,
      centerY: 540,
      width: 480,
      height: 270,
      rotationDeg: 0,
    });
    // Text: its measured size plus the box padding on each side.
    expect(boxOf(text)).toMatchObject({ centerX: 960, width: 220, height: 100 });
  });

  it("snaps a box's centre or sides to the closest guide within the distance", () => {
    const { text } = targets();
    const guides = guidesFor({ aspectRatio: "16:9", safeZonePreset: "youtube" });
    // Centre 6 units right of the middle: snaps back.
    const near = boxOf(text, movedTo(text, IDENTITY, 966, 300));
    expect(snapBox(near, guides, 8)).toMatchObject({
      dx: -6,
      dy: 0,
      hits: [expect.objectContaining({ label: "centre" })],
    });
    // Left side 5 units right of the safe zone (5% of 1920 = 96): the side lines up.
    const left = boxOf(text, movedTo(text, IDENTITY, 96 + 5 + 110, 540));
    const snapped = snapBox(left, guides, 8);
    expect(snapped.dx).toBeCloseTo(-5, 4);
    expect(snapped).toMatchObject({
      dy: 0,
      hits: [
        expect.objectContaining({ label: "safe zone left" }),
        expect.objectContaining({ label: "middle" }),
      ],
    });
    expect(snapBox(boxOf(text, movedTo(text, IDENTITY, 700, 300)), guides, 8).hits).toEqual([]);
  });

  it("scales by the distance from the centre, rotates with snapping, and nudges by pixels", () => {
    const { logo } = targets();
    const box = boxOf(logo);
    const corner = { x: box.centerX + box.width / 2, y: box.centerY + box.height / 2 };
    const doubled = { x: box.centerX + box.width, y: box.centerY + box.height };
    expect(scaledByDrag(logo, logo.transform, corner, doubled).scale).toBe(0.5);
    // Dragged a quarter turn clockwise from the top of the box.
    const top = { x: box.centerX, y: box.centerY - 100 };
    const right = { x: box.centerX + 100, y: box.centerY + 3 };
    expect(rotatedByDrag(logo, logo.transform, top, right, false).rotationDeg).toBe(90);
    const slightly = { x: box.centerX + 30, y: box.centerY - 100 };
    expect(rotatedByDrag(logo, logo.transform, top, slightly, false).rotationDeg).toBeCloseTo(
      16.7,
      1,
    );
    expect(rotatedByDrag(logo, logo.transform, top, slightly, true).rotationDeg).toBe(15);
    const moved = nudged(logo, logo.transform, 10, -1);
    expect(boxOf(logo, moved).centerX).toBeCloseTo(1450, 4);
    expect(boxOf(logo, moved).centerY).toBeCloseTo(539, 4);
  });

  it("hit-tests rotated boxes, topmost first", () => {
    const { logo, text } = targets();
    expect(overlayAt([logo, text], 960, 540)?.ref.clipId).toBe("text");
    expect(overlayAt([logo, text], 1440, 540)?.ref.clipId).toBe("logo-clip");
    expect(overlayAt([logo, text], 100, 100)).toBeNull();
    const turned = boxOf(text, { ...IDENTITY, rotationDeg: 90 });
    // 220 wide, 100 tall, turned upright: 100 wide and 220 tall.
    expect(boxContains(turned, 960, 540 + 100)).toBe(true);
    expect(boxContains(turned, 960 + 100, 540)).toBe(false);
  });
});
