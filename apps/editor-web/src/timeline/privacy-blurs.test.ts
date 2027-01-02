import type { ClipV1, PrivacyFindingV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { reduceEditCommand, validateProject } from "@opencut/timeline-core";
import { describe, expect, it } from "vitest";

import { sequentialIds } from "../test-support/fake-service.js";
import { buildPrivacyBlurs, placeFindings } from "./privacy-blurs.js";
import { activeVariantOf } from "./timeline-edits.js";

const S = 1_000_000;

/** A 1920x1080 screen recording, source 10-30 s at Timeline 5-25 s, optionally placed. */
function lesson(transform: ClipV1["transform"] = null): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("privacy");
  const probe = MEDIA_FIXTURES.youtubeImage.expectedProbe;
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "rec",
    kind: "video",
    probe: {
      ...probe,
      durationUs: 60 * S,
      streams: [{ ...probe.streams[0]!, kind: "video", width: 1920, height: 1080 }],
    },
  });
  builder.withTrack("video", { id: "v" });
  builder.withClip("v", "rec", {
    id: "screen",
    timelineStartUs: 5 * S,
    timelineDurationUs: 20 * S,
    sourceStartUs: 10 * S,
    sourceDurationUs: 20 * S,
    transform,
  });
  return builder.build();
}

const finding = (
  startUs: number,
  endUs: number,
  region = { x: 0.2, y: 0.4, width: 0.3, height: 0.05 },
): PrivacyFindingV1 => ({
  kind: "api_key",
  preview: "sk-p…tUv",
  startUs,
  endUs,
  region,
});

const ref = { trackId: "v", clipId: "screen" };

describe("placing what the privacy scan found", () => {
  it("maps source time to the clip's place on the Timeline, and leaves out what it does not show", () => {
    const placed = placeFindings(lesson(), ref, [
      finding(12 * S, 15 * S),
      // Starts before the clip's part of the file: only its shown part.
      finding(8 * S, 11 * S),
      // After it: not shown.
      finding(40 * S, 42 * S),
    ]);
    expect(placed.map((item) => item.range)).toEqual([
      { startUs: 7 * S, endUs: 10 * S },
      { startUs: 5 * S, endUs: 6 * S },
    ]);
    // A full-frame video: the same fractions on the canvas.
    expect(placed[0]!.region).toEqual({ x: 0.2, y: 0.4, width: 0.3, height: 0.05 });
  });

  it("follows the clip's crop, size and position", () => {
    // Cropped by a quarter on the left, half size, moved right by a quarter of the canvas.
    const placed = placeFindings(
      lesson({
        x: 0.25,
        y: 0,
        scale: 0.5,
        rotationDeg: 0,
        cropTop: 0,
        cropRight: 0,
        cropBottom: 0,
        cropLeft: 0.25,
      }),
      ref,
      [
        finding(12 * S, 13 * S, { x: 0.5, y: 0.5, width: 0.1, height: 0.1 }),
        finding(12 * S, 13 * S, { x: 0.05, y: 0.5, width: 0.1, height: 0.1 }),
      ],
    );
    // The kept 1440x1080 fits the canvas at 1440x1080, halved to 720x540, centred at
    // 1440, 540: it spans x 1080-1800. x 0.5 of the frame is a third into the kept part.
    expect(placed).toHaveLength(1);
    expect(placed[0]!.region.x).toBeCloseTo((1080 + 720 / 3) / 1920, 3);
    expect(placed[0]!.region.width).toBeCloseTo((720 * (0.1 / 0.75)) / 1920, 3);
    expect(placed[0]!.region.y).toBeCloseTo((270 + 270) / 1080, 3);
  });

  it("adds a blur for each, on free graphics tracks, as one valid project", () => {
    const snapshot = lesson();
    const placed = placeFindings(snapshot, ref, [finding(12 * S, 15 * S), finding(13 * S, 16 * S)]);
    const built = buildPrivacyBlurs(snapshot, placed, sequentialIds("p"));
    const after = built.commands.reduce(
      (current, command) => reduceEditCommand(current, command),
      snapshot,
    );
    expect(validateProject(after).success).toBe(true);
    expect(built.clips).toHaveLength(2);
    const blurs = activeVariantOf(after)!
      .tracks.flatMap((track) => track.clips.map((clip) => ({ track: track.id, clip })))
      .filter(({ clip }) => clip.generatedContent?.type === "blur");
    expect(blurs.map(({ clip }) => [clip.timelineStartUs, clip.timelineDurationUs])).toEqual([
      [7 * S, 3 * S],
      [8 * S, 3 * S],
    ]);
    // They overlap in time, so they are on two tracks.
    expect(new Set(blurs.map(({ track }) => track)).size).toBe(2);
  });
});
