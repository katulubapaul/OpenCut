import type { ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { cropVariantToRange } from "./crop.js";
import { validateProject } from "./domain-models.js";

const S = 1_000_000;

/**
 * A lecture: the recording at 0-30 s (source 10-40 s, with fades), its sound at 0-30 s at
 * double speed over source 0-60 s, a caption at 8-14 s, a title on a Track without ripple
 * at 18-22 s, a slide picture at 30-40 s joined to the recording by a fade, and chapter
 * markers at 0, 12 and 25 s.
 */
function lecture(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("crop");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "rec",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 60 * S },
  });
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "slide" });
  builder.withTrack("video", { id: "v" });
  builder.withTrack("audio", { id: "a" });
  builder.withTrack("caption", { id: "c" });
  builder.withTrack("graphic", { id: "g", rippleEnabled: false });
  builder.withClip("v", "rec", {
    id: "screen",
    timelineStartUs: 0,
    timelineDurationUs: 30 * S,
    sourceStartUs: 10 * S,
    sourceDurationUs: 30 * S,
    fadeInUs: S,
    fadeOutUs: S,
  });
  builder.withClip("v", "slide", {
    id: "end",
    timelineStartUs: 30 * S,
    timelineDurationUs: 10 * S,
    sourceStartUs: 0,
    sourceDurationUs: 10 * S,
  });
  builder.withClip("a", "rec", {
    id: "voice",
    timelineStartUs: 0,
    timelineDurationUs: 30 * S,
    sourceStartUs: 0,
    sourceDurationUs: 60 * S,
    gain: 1,
  });
  builder.withClip("c", null, {
    id: "cap",
    timelineStartUs: 8 * S,
    timelineDurationUs: 6 * S,
    generatedContent: {
      type: "caption",
      text: "Halves",
      style: {
        fontFamily: "sans-serif",
        fontSizePx: 40,
        color: "#fff",
        backgroundColor: null,
        align: "center",
      },
    },
  });
  builder.withClip("g", null, {
    id: "title",
    timelineStartUs: 18 * S,
    timelineDurationUs: 4 * S,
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
        tracks: variant.tracks.map((track) =>
          track.id === "v"
            ? {
                ...track,
                transitions: [
                  {
                    id: "t",
                    kind: "fade",
                    fromClipId: "screen",
                    toClipId: "end",
                    durationUs: 500_000,
                    easing: "linear",
                    audioCrossfade: false,
                  },
                ],
              }
            : track,
        ),
        markers: [
          { id: "m1", atUs: 0, label: "Intro", color: "blue" },
          { id: "m2", atUs: 12 * S, label: "Halves", color: "blue" },
          { id: "m3", atUs: 25 * S, label: "Quarters", color: "blue" },
        ],
      },
    },
  };
}

const clipsOf = (snapshot: ProjectSnapshotV1, trackId: string) =>
  snapshot.variants[snapshot.activeVariantId]!.tracks.find(
    (track) => track.id === trackId,
  )!.clips.map((clip) => ({
    at: clip.timelineStartUs / S,
    length: clip.timelineDurationUs / S,
    from: clip.sourceStartUs / S,
    source: clip.sourceDurationUs / S,
    fadeIn: clip.fadeInUs,
    fadeOut: clip.fadeOutUs,
  }));

describe("cutting a version to a range", () => {
  it("keeps what plays in the range, from 0, on every track", () => {
    const snapshot = lecture();
    const part = cropVariantToRange(snapshot, snapshot.activeVariantId, {
      startUs: 12 * S,
      endUs: 25 * S,
    });
    expect(validateProject(part).success).toBe(true);
    const variant = part.variants[part.activeVariantId]!;
    expect(variant.durationUs).toBe(13 * S);
    // The recording shows source 22-35 s; its fades were at edges that are cut away.
    expect(clipsOf(part, "v")).toEqual([
      { at: 0, length: 13, from: 22, source: 13, fadeIn: undefined, fadeOut: undefined },
    ]);
    // Double speed: 13 s of the Timeline is 26 s of its file.
    expect(clipsOf(part, "a")).toEqual([
      { at: 0, length: 13, from: 24, source: 26, fadeIn: undefined, fadeOut: undefined },
    ]);
    expect(clipsOf(part, "c").map(({ at, length }) => [at, length])).toEqual([[0, 2]]);
    // The title on the Track without ripple moves with the part.
    expect(clipsOf(part, "g").map(({ at, length }) => [at, length])).toEqual([[6, 4]]);
    expect(variant.markers).toEqual([{ id: "m2", atUs: 0, label: "Halves", color: "blue" }]);
    expect(variant.tracks.find((track) => track.id === "v")!.transitions).toEqual([]);
    // The project itself is not changed.
    expect(snapshot.variants[snapshot.activeVariantId]!.durationUs).toBe(40 * S);
  });

  it("keeps a transition when both its clips are whole in the range, and holds pictures", () => {
    const snapshot = lecture();
    const part = cropVariantToRange(snapshot, snapshot.activeVariantId, {
      startUs: 0,
      endUs: 35 * S,
    });
    const v = part.variants[part.activeVariantId]!.tracks.find((track) => track.id === "v")!;
    expect(v.transitions).toHaveLength(0);
    const whole = cropVariantToRange(snapshot, snapshot.activeVariantId, {
      startUs: 0,
      endUs: 40 * S,
    });
    expect(
      whole.variants[whole.activeVariantId]!.tracks.find((track) => track.id === "v")!.transitions,
    ).toHaveLength(1);
    // The slide, cut to 5 s, shows for 5 s.
    expect(clipsOf(part, "v")[1]).toMatchObject({ at: 30, length: 5, from: 0, source: 5 });
    expect(clipsOf(part, "v")[0]).toMatchObject({ fadeIn: 1_000_000, fadeOut: 1_000_000 });
  });

  it("gives a valid project for any range", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 399 }), fc.integer({ min: 1, max: 400 }), (a, b) => {
        const snapshot = lecture();
        const startUs = Math.min(a, b - 1) * 100_000;
        const endUs = Math.max(a + 1, b) * 100_000;
        const part = cropVariantToRange(snapshot, snapshot.activeVariantId, { startUs, endUs });
        expect(validateProject(part).success).toBe(true);
        expect(part.variants[part.activeVariantId]!.durationUs).toBeLessThanOrEqual(
          endUs - startUs,
        );
      }),
      { numRuns: 200 },
    );
  });
});
