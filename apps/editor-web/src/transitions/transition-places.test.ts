import type { TrackV1, TransitionV1 } from "@opencut/contracts";
import { describe, expect, it } from "vitest";

import {
  cutNear,
  describeTransition,
  durationFromEdge,
  recentKinds,
  rememberKind,
  secondsText,
} from "./transition-places.js";

const clip = (id: string, start: number, length: number) => ({
  id,
  assetId: null,
  timelineStartUs: start,
  timelineDurationUs: length,
  sourceStartUs: 0,
  sourceDurationUs: length,
  transform: null,
  gain: null,
  generatedContent: null,
});

const track = (transitions: TransitionV1[] = []): TrackV1 => ({
  id: "v",
  kind: "video",
  order: 0,
  rippleEnabled: false,
  clips: [
    clip("a", 0, 2_000_000),
    clip("b", 2_000_000, 2_000_000),
    clip("c", 5_000_000, 1_000_000),
  ],
  transitions,
});

const fadeOut: TransitionV1 = {
  id: "out",
  kind: "fade",
  fromClipId: "c",
  toClipId: null,
  durationUs: 400_000,
  easing: "linear",
  audioCrossfade: false,
};

describe("transition places", () => {
  it("finds the Cut near a time, and only on video and graphic Tracks", () => {
    expect(cutNear(track(), 2_100_000, 200_000)).toEqual({
      trackId: "v",
      fromClipId: "a",
      toClipId: "b",
    });
    expect(cutNear(track(), 2_300_000, 200_000)).toBeNull();
    // A gap is not a Cut.
    expect(cutNear(track(), 4_500_000, 600_000)).toBeNull();
    expect(cutNear({ ...track(), kind: "audio" }, 2_000_000, 200_000)).toBeNull();
  });

  it("turns an edge drag into a duration: symmetric at a Cut, one-sided at a fade", () => {
    const cut: TransitionV1 = { ...fadeOut, id: "cut", fromClipId: "a", toClipId: "b" };
    expect(durationFromEdge(track([cut]), cut, "end", 2_300_000)).toBe(600_000);
    expect(durationFromEdge(track([cut]), cut, "start", 1_600_000)).toBe(800_000);
    // The fade out ends at 6 s; its start edge moves alone.
    expect(durationFromEdge(track([fadeOut]), fadeOut, "start", 5_250_000)).toBe(750_000);
    // Never shorter than one frame.
    expect(durationFromEdge(track([fadeOut]), fadeOut, "start", 6_000_000)).toBe(34_000);
  });

  it("describes Transitions for assistive technology", () => {
    const names = (id: string) => `clip ${id.toUpperCase()}`;
    expect(describeTransition(fadeOut, names)).toBe(
      "Fade transition, 0.4 seconds, linear, fading out clip C, sound not blended",
    );
    expect(secondsText(1_000_000)).toBe("1 second");
    expect(secondsText(1_250_000)).toBe("1.25 seconds");
  });

  it("keeps recent kinds, newest first, ignoring unknown or broken entries", () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    };
    for (const kind of ["fade", "wipe_left", "fade", "a", "b", "c", "d", "e", "radial"]) {
      if (kind.length > 1) rememberKind(storage, kind);
    }
    expect(recentKinds(storage)).toEqual(["radial", "fade", "wipe_left"]);
    store.set("opencut.recentTransitions", '["sparkle", "pixelize", 3]');
    expect(recentKinds(storage)).toEqual(["pixelize"]);
    store.set("opencut.recentTransitions", "{broken");
    expect(recentKinds(storage)).toEqual([]);
    expect(recentKinds(null)).toEqual([]);
  });
});
