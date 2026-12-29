import { describe, expect, it } from "vitest";

import {
  ease,
  EASINGS,
  EMPHASIS_PRESETS,
  ENTRANCE_PRESETS,
  entranceDelta,
  evaluateMotion,
  fittedEntrances,
  keyframeValue,
  REST,
  risingLetter,
  valueNoise,
  visibleUnits,
  type ClipAnimation,
} from "./index.js";

const BASE = { x: 0, y: 0.3, scale: 1, rotationDeg: 0, opacity: 1 };

function animation(change: Partial<ClipAnimation>): ClipAnimation {
  return { in: null, out: null, emphasis: null, keyframes: [], ...change };
}

describe("easing", () => {
  it("starts at 0 and ends at 1 for every curve", () => {
    for (const easing of EASINGS) {
      expect([ease(easing, 0), ease(easing, 1)], easing).toEqual([0, 1]);
      expect([ease(easing, -1), ease(easing, 2)], easing).toEqual([0, 1]);
    }
  });

  it("shapes progress as named", () => {
    expect(ease("linear", 0.25)).toBe(0.25);
    expect(ease("ease_in", 0.5)).toBeLessThan(0.5);
    expect(ease("ease_out", 0.5)).toBeGreaterThan(0.5);
    expect(ease("ease_in_out", 0.5)).toBeCloseTo(0.5);
    // Back overshoots its end before settling.
    expect(Math.max(...[0.6, 0.7, 0.8, 0.9].map((t) => ease("back", t)))).toBeGreaterThan(1);
    expect(ease("step", 0.99)).toBe(0);
  });
});

describe("presets", () => {
  it("are at rest when the away amount is 0, for every In and Out", () => {
    for (const preset of ENTRANCE_PRESETS) {
      const { reveal, ...values } = entranceDelta(preset, 0);
      expect({ ...values, reveal: REST.reveal }, preset).toEqual(REST);
      // Reveals are complete at rest.
      expect(reveal.kind === "none" || reveal.progress === 1, preset).toBe(true);
    }
  });

  it("are away at amount 1", () => {
    expect(entranceDelta("fade", 1).opacity).toBe(0);
    expect(entranceDelta("slide_up", 1)).toMatchObject({ dy: 0.08, opacity: 0 });
    expect(entranceDelta("slide_left", 1)).toMatchObject({ dx: 0.08 });
    expect(entranceDelta("pop", 1).scale).toBe(0);
    expect(entranceDelta("typewriter", 1).reveal).toEqual({ kind: "chars", progress: 0 });
  });

  it("noise is repeatable and bounded", () => {
    expect(valueNoise(3.3, 1)).toBe(valueNoise(3.3, 1));
    for (let x = 0; x < 20; x += 0.37) expect(Math.abs(valueNoise(x))).toBeLessThanOrEqual(1);
  });
});

describe("evaluateMotion", () => {
  it("is the base state without animation", () => {
    expect(
      evaluateMotion({ durationUs: 3_000_000, timeUs: 1_000_000, base: BASE, animation: null }),
    ).toEqual({
      ...BASE,
      blurPx: 0,
      glow: 0,
      reveal: { kind: "none" },
    });
  });

  it("slides in, rests, and fades out", () => {
    const slide = animation({
      in: { preset: "slide_up", durationUs: 500_000, easing: "linear" },
      out: { preset: "fade", durationUs: 500_000, easing: "linear" },
    });
    const at = (timeUs: number) =>
      evaluateMotion({ durationUs: 3_000_000, timeUs, base: BASE, animation: slide });
    expect(at(0)).toMatchObject({ y: 0.38, opacity: 0 });
    expect(at(250_000).y).toBeCloseTo(0.34);
    expect(at(250_000).opacity).toBeCloseTo(0.5);
    expect(at(1_500_000)).toMatchObject({ y: 0.3, opacity: 1 });
    expect(at(2_750_000).opacity).toBeCloseTo(0.5);
    expect(at(3_000_000).opacity).toBe(0);
  });

  it("shrinks In and Out to fit a short Clip", () => {
    expect(
      fittedEntrances(600_000, {
        in: { preset: "fade", durationUs: 600_000, easing: "linear" },
        out: { preset: "fade", durationUs: 200_000, easing: "linear" },
      }),
    ).toEqual({ inUs: 450_000, outUs: 150_000 });
  });

  it("adds Emphasis between In and Out, easing it in at the edges", () => {
    const pulse = animation({ emphasis: { preset: "pulse", periodUs: 1_000_000, strength: 1 } });
    const at = (timeUs: number) =>
      evaluateMotion({ durationUs: 4_000_000, timeUs, base: BASE, animation: pulse });
    expect(at(0).scale).toBe(1);
    expect(at(500_000).scale).toBeCloseTo(1.08);
    expect(at(1_000_000).scale).toBeCloseTo(1);
    expect(at(4_000_000).scale).toBe(1);
    for (const preset of EMPHASIS_PRESETS) {
      const state = evaluateMotion({
        durationUs: 4_000_000,
        timeUs: 0,
        base: BASE,
        animation: animation({ emphasis: { preset, periodUs: 800_000, strength: 1 } }),
      });
      expect(
        [state.x, state.y, state.scale, state.rotationDeg, state.opacity, state.glow],
        preset,
      ).toEqual([0, 0.3, 1, 0, 1, 0]);
    }
  });

  it("interpolates Keyframes with their easing, holding before the first and after the last", () => {
    const keyframes = [
      { atUs: 1_000_000, property: "x" as const, value: -0.2, easing: "linear" as const },
      { atUs: 2_000_000, property: "x" as const, value: 0.2, easing: "step" as const },
      { atUs: 3_000_000, property: "x" as const, value: 0, easing: "linear" as const },
    ];
    expect(keyframeValue(keyframes, "x", 0, 0.5)).toBe(-0.2);
    expect(keyframeValue(keyframes, "x", 1_500_000, 0.5)).toBeCloseTo(0);
    expect(keyframeValue(keyframes, "x", 2_500_000, 0.5)).toBe(0.2);
    expect(keyframeValue(keyframes, "x", 3_500_000, 0.5)).toBe(0);
    expect(keyframeValue(keyframes, "y", 1_500_000, 0.5)).toBe(0.5);
  });

  it("applies In and Out on top of Keyframed values", () => {
    const state = evaluateMotion({
      durationUs: 2_000_000,
      timeUs: 0,
      base: BASE,
      animation: animation({
        in: { preset: "slide_left", durationUs: 400_000, easing: "linear" },
        keyframes: [{ atUs: 0, property: "x", value: 0.1, easing: "linear" }],
      }),
    });
    expect(state.x).toBeCloseTo(0.18);
  });
});

describe("text reveals", () => {
  it("counts visible letters or words", () => {
    expect(visibleUnits(0, 10)).toBe(0);
    expect(visibleUnits(0.35, 10)).toBe(3);
    expect(visibleUnits(1, 10)).toBe(10);
  });

  it("raises letters one after another", () => {
    expect(risingLetter(0, 5, 0)).toEqual({ offsetEm: 0.6, opacity: 0 });
    expect(risingLetter(0, 5, 0.4)).toEqual({ offsetEm: 0, opacity: 1 });
    expect(risingLetter(4, 5, 0.4).opacity).toBe(0);
    expect(risingLetter(4, 5, 1)).toEqual({ offsetEm: 0, opacity: 1 });
  });
});
