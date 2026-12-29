import { describe, expect, it } from "vitest";

import { clipAudioLevelAt, clipFadeAt, isClipAudible } from "./audio.js";

const clip = {
  gain: 0.8,
  muted: false,
  fadeInUs: 1_000_000,
  fadeOutUs: 2_000_000,
  timelineDurationUs: 10_000_000,
};

describe("clip audio level", () => {
  it("rises linearly over the fade in and falls over the fade out", () => {
    expect(clipFadeAt(clip, 0)).toBe(0);
    expect(clipFadeAt(clip, 500_000)).toBe(0.5);
    expect(clipFadeAt(clip, 1_000_000)).toBe(1);
    expect(clipFadeAt(clip, 5_000_000)).toBe(1);
    expect(clipFadeAt(clip, 9_000_000)).toBe(0.5);
    expect(clipFadeAt(clip, 10_000_000)).toBe(0);
    // Outside the Clip (in its Handles during a Transition) the fades stay at silence.
    expect(clipFadeAt(clip, -100)).toBe(0);
    expect(clipFadeAt(clip, 10_000_100)).toBe(0);
  });

  it("is the volume times the fade, and silent when muted or without volume", () => {
    expect(clipAudioLevelAt(clip, 500_000)).toBeCloseTo(0.4);
    expect(clipAudioLevelAt(clip, 5_000_000)).toBeCloseTo(0.8);
    expect(clipAudioLevelAt({ ...clip, muted: true }, 5_000_000)).toBe(0);
    expect(clipAudioLevelAt({ ...clip, gain: null }, 5_000_000)).toBe(0);
    expect(isClipAudible({ gain: 1 })).toBe(true);
    expect(isClipAudible({ gain: 0 })).toBe(false);
    expect(isClipAudible({ gain: 1, muted: true })).toBe(false);
  });

  it("treats clips made before fades existed as unfaded", () => {
    expect(clipAudioLevelAt({ gain: 1, timelineDurationUs: 1_000 }, 0)).toBe(1);
  });
});
