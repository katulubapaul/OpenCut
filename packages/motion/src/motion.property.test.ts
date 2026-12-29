import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  EASINGS,
  EMPHASIS_PRESETS,
  ENTRANCE_PRESETS,
  evaluateMotion,
  fittedEntrances,
  KEYFRAME_PROPERTIES,
  type ClipAnimation,
  type Easing,
  type Keyframe,
} from "./index.js";

/*
 * Property: Motion is deterministic, lands on its rest state, and follows its Keyframes.
 * For any overlay animation:
 * - evaluating the same input twice gives the same state;
 * - when In has ended and Out has not begun, at those boundaries, the overlay is at its
 *   rest state (the base values, nothing hidden, no Emphasis);
 * - at each Keyframe time the property has the Keyframe's value, and it changes
 *   continuously through Keyframe times unless the easing is "step".
 */

const easing = fc.constantFrom<Easing>(...EASINGS);
const entrance = fc.option(
  fc.record({
    preset: fc.constantFrom(...ENTRANCE_PRESETS),
    durationUs: fc.integer({ min: 1, max: 2_000_000 }),
    easing,
  }),
  { nil: null },
);
const emphasis = fc.option(
  fc.record({
    preset: fc.constantFrom(...EMPHASIS_PRESETS),
    periodUs: fc.integer({ min: 100_000, max: 3_000_000 }),
    strength: fc.double({ min: 0, max: 1, noNaN: true }),
  }),
  { nil: null },
);
const base = fc.record({
  x: fc.double({ min: -1, max: 1, noNaN: true }),
  y: fc.double({ min: -1, max: 1, noNaN: true }),
  scale: fc.double({ min: 0.1, max: 4, noNaN: true }),
  rotationDeg: fc.double({ min: -360, max: 360, noNaN: true }),
  opacity: fc.double({ min: 0, max: 1, noNaN: true }),
});

describe("Property: Motion is deterministic, lands on its rest state, and follows its Keyframes", () => {
  it("is deterministic and at rest where In ends and Out begins", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1_000, max: 20_000_000 }),
        entrance,
        entrance,
        emphasis,
        base,
        fc.double({ min: 0, max: 1, noNaN: true }),
        (durationUs, inAnimation, outAnimation, emphasisAnimation, rest, at) => {
          const animation: ClipAnimation = {
            in: inAnimation,
            out: outAnimation,
            emphasis: emphasisAnimation,
            keyframes: [],
          };
          const timeUs = Math.round(at * durationUs);
          const input = { durationUs, timeUs, base: rest, animation };
          expect(evaluateMotion(input)).toEqual(evaluateMotion(structuredClone(input)));

          const { inUs, outUs } = fittedEntrances(durationUs, animation);
          const expected = {
            ...rest,
            opacity: Math.min(1, Math.max(0, rest.opacity)),
            blurPx: 0,
            glow: 0,
            reveal: { kind: "none" },
          };
          for (const boundary of [inUs, durationUs - outUs]) {
            const state = evaluateMotion({ ...input, timeUs: boundary });
            expect(state.x).toBeCloseTo(expected.x, 12);
            expect(state.y).toBeCloseTo(expected.y, 12);
            expect(state.scale).toBeCloseTo(expected.scale, 12);
            expect(state.rotationDeg).toBeCloseTo(expected.rotationDeg, 12);
            expect(state.opacity).toBeCloseTo(expected.opacity, 12);
            expect([state.blurPx, state.glow, state.reveal]).toEqual([0, 0, { kind: "none" }]);
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("hits each Keyframe's value and passes through Keyframes without jumps", () => {
    const keyframes = fc
      .uniqueArray(
        fc.record({
          atUs: fc.integer({ min: 0, max: 1_000 }).map((step) => step * 10_000),
          property: fc.constantFrom(...KEYFRAME_PROPERTIES),
          value: fc.double({ min: -10, max: 10, noNaN: true }),
          easing,
        }),
        {
          minLength: 1,
          maxLength: 8,
          selector: (keyframe) => `${keyframe.property}@${String(keyframe.atUs)}`,
        },
      )
      .map((items) => items as Keyframe[]);
    fc.assert(
      fc.property(keyframes, (frames) => {
        const animation: ClipAnimation = { in: null, out: null, emphasis: null, keyframes: frames };
        const neutral = { x: 0, y: 0, scale: 1, rotationDeg: 0, opacity: 1 };
        const read = (state: ReturnType<typeof evaluateMotion>, property: Keyframe["property"]) =>
          property === "rotation" ? state.rotationDeg : state[property];
        const at = (timeUs: number) =>
          evaluateMotion({ durationUs: 10_000_000, timeUs, base: neutral, animation });
        for (const frame of frames) {
          const expected =
            frame.property === "scale"
              ? Math.max(0, frame.value)
              : frame.property === "opacity"
                ? Math.min(1, Math.max(0, frame.value))
                : frame.value;
          expect(read(at(frame.atUs), frame.property)).toBeCloseTo(expected, 9);

          // Just before a Keyframe, the value is close to it unless the previous
          // Keyframe of the property steps.
          const previous = frames
            .filter((other) => other.property === frame.property && other.atUs < frame.atUs)
            .sort((a, b) => b.atUs - a.atUs)[0];
          if (previous === undefined || previous.easing === "step") continue;
          const before = read(at(frame.atUs - 1), frame.property);
          const jump = Math.abs(frame.value - previous.value);
          expect(Math.abs(before - read(at(frame.atUs), frame.property))).toBeLessThanOrEqual(
            0.05 * jump + 1e-9,
          );
        }
      }),
      { numRuns: 300 },
    );
  });
});
