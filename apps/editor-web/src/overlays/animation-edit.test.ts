import type { ClipAnimationV1, VisualTransform } from "@opencut/contracts";
import { describe, expect, it } from "vitest";

import {
  EMPTY_ANIMATION,
  isEmptyAnimation,
  keyframedTransform,
  placementAt,
  placementCommands,
  withKeyframe,
} from "./animation-edit.js";

const BASE: VisualTransform = {
  x: 0.1,
  y: 0,
  scale: 1,
  rotationDeg: 0,
  cropTop: 0,
  cropRight: 0,
  cropBottom: 0,
  cropLeft: 0,
};

const moving: ClipAnimationV1 = {
  ...EMPTY_ANIMATION,
  keyframes: [
    { atUs: 0, property: "x", value: -0.2, easing: "linear" },
    { atUs: 1_000_000, property: "x", value: 0.2, easing: "linear" },
  ],
};

describe("animation editing", () => {
  it("adds or replaces Keyframes in time order", () => {
    const one = withKeyframe(null, { atUs: 500_000, property: "scale", value: 2, easing: "back" });
    const two = withKeyframe(one, { atUs: 0, property: "scale", value: 1, easing: "linear" });
    const replaced = withKeyframe(two, {
      atUs: 500_000,
      property: "scale",
      value: 3,
      easing: "linear",
    });
    expect(replaced.keyframes.map((item) => [item.atUs, item.value])).toEqual([
      [0, 1],
      [500_000, 3],
    ]);
    expect(isEmptyAnimation(EMPTY_ANIMATION)).toBe(true);
    expect(isEmptyAnimation(one)).toBe(false);
  });

  it("shows keyframed placement at a time, and places keyframed properties with a Keyframe", () => {
    const clip = { animation: moving, opacity: 1, transform: BASE };
    expect(keyframedTransform(clip, BASE, 500_000)).toMatchObject({ x: 0, y: 0 });
    // Moving at 0.5 s: x is keyframed, so it gets a Keyframe; y changes the transform.
    const placed = { ...BASE, x: 0.3, y: 0.05 };
    const result = placementAt(clip, BASE, placed, 500_000);
    expect(result.transform).toMatchObject({ x: 0.1, y: 0.05 });
    expect(result.animation?.keyframes).toEqual([
      { atUs: 0, property: "x", value: -0.2, easing: "linear" },
      { atUs: 500_000, property: "x", value: 0.3, easing: "ease_in_out" },
      { atUs: 1_000_000, property: "x", value: 0.2, easing: "linear" },
    ]);
    expect(
      placementCommands("v", { trackId: "g", clipId: "c" }, clip, BASE, placed, 1, 500_000).map(
        (command) => command.type,
      ),
    ).toEqual(["set_clip_transform", "set_clip_animation"]);
    // Without Keyframes, only the transform changes.
    expect(
      placementCommands(
        "v",
        { trackId: "g", clipId: "c" },
        { animation: null, opacity: 1, transform: BASE },
        BASE,
        placed,
        1,
        500_000,
      ).map((command) => command.type),
    ).toEqual(["set_clip_transform"]);
  });
});
