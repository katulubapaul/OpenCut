import { describe, expect, it } from "vitest";

import { composeAt, sourceTimeAt } from "./composition.js";
import { lessonSnapshot } from "./test-support.js";

describe("composeAt", () => {
  it("draws layers in track order, bottom first, and skips chapter markers", () => {
    const composition = composeAt(lessonSnapshot(), 1_500_000);
    expect(composition.layers.map((layer) => [layer.index, layer.kind, layer.clipId])).toEqual([
      [0, "video", "base"],
      [1, "image", "logo"],
      [2, "caption", "cap"],
    ]);
    expect(composition.canvas).toEqual({ width: 1920, height: 1080 });
  });

  it("follows track order rather than track position in the list", () => {
    const snapshot = lessonSnapshot();
    const variant = snapshot.variants[snapshot.activeVariantId];
    if (variant === undefined) throw new Error("No variant");
    // Put the graphic track below the video track.
    snapshot.variants[snapshot.activeVariantId] = {
      ...variant,
      tracks: variant.tracks.map((track) =>
        track.id === "graphic-b"
          ? { ...track, order: 0 }
          : track.id === "video-a"
            ? { ...track, order: 1 }
            : track,
      ),
    };
    expect(composeAt(snapshot, 1_500_000).layers.map((layer) => layer.clipId)).toEqual([
      "logo",
      "base",
      "cap",
    ]);
  });

  it("uses half-open clip intervals", () => {
    const snapshot = lessonSnapshot();
    expect(composeAt(snapshot, 1_000_000).layers.map((layer) => layer.clipId)).toContain("logo");
    expect(composeAt(snapshot, 3_000_000).layers.map((layer) => layer.clipId)).not.toContain(
      "logo",
    );
    expect(composeAt(snapshot, 2_000_000).layers.map((layer) => layer.clipId)).not.toContain("cap");
    expect(composeAt(snapshot, 4_000_000).layers).toEqual([]);
  });

  it("maps timeline time to source time", () => {
    const composition = composeAt(lessonSnapshot(), 1_500_000);
    expect(composition.layers[0]).toMatchObject({ kind: "video", sourceTimeUs: 2_500_000 });
    expect(composition.layers[2]).toMatchObject({ kind: "caption", text: "Fractions" });
    // A clip playing its source at double speed.
    const clip = {
      id: "c",
      assetId: "a",
      timelineStartUs: 1_000_000,
      timelineDurationUs: 1_000_000,
      sourceStartUs: 500_000,
      sourceDurationUs: 2_000_000,
      transform: null,
      gain: 1,
      generatedContent: null,
    };
    expect(sourceTimeAt(clip, 1_250_000)).toBe(1_000_000);
    expect(sourceTimeAt(clip, 1_000_001)).toBe(500_002);
  });

  it("makes video and audio clips audible and images silent", () => {
    const snapshot = lessonSnapshot();
    expect(composeAt(snapshot, 1_500_000).audio.map((voice) => [voice.clipId, voice.gain])).toEqual(
      [["base", 0.8]],
    );
    expect(composeAt(snapshot, 2_100_000).audio).toEqual([
      expect.objectContaining({
        clipId: "base",
        sourceTimeUs: 3_100_000,
        timelineEndUs: 4_000_000,
      }),
      expect.objectContaining({ clipId: "voice", sourceTimeUs: 100_000, gain: 1 }),
    ]);
  });

  it("marks clips of missing assets instead of dropping them", () => {
    const snapshot = lessonSnapshot();
    const lecture = snapshot.assets["lecture"];
    if (lecture === undefined) throw new Error("No asset");
    snapshot.assets["lecture"] = { ...lecture, availability: "missing" };
    const composition = composeAt(snapshot, 1_500_000);
    expect(composition.layers[0]).toMatchObject({ clipId: "base", available: false });
    expect(composition.layers[1]).toMatchObject({ clipId: "logo", available: true });
    expect(composition.audio[0]).toMatchObject({ clipId: "base", available: false });
  });

  it("uses the 9:16 canvas for vertical variants", () => {
    const snapshot = lessonSnapshot();
    const variant = snapshot.variants[snapshot.activeVariantId];
    if (variant === undefined) throw new Error("No variant");
    snapshot.variants[variant.id] = { ...variant, aspectRatio: "9:16" };
    expect(composeAt(snapshot, 0).canvas).toEqual({ width: 1080, height: 1920 });
    expect(() => composeAt(snapshot, 0, "nope")).toThrow(RangeError);
  });
});
