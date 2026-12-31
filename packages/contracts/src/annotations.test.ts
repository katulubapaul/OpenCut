import { describe, expect, it } from "vitest";

import { annotationBox, annotationProgress, ARROW_DRAW_US } from "./annotations.js";

describe("annotations", () => {
  it("draws an arrow from its tail in 0.3 s, easing out; other shapes appear at once", () => {
    expect(annotationProgress("arrow", 0)).toBe(0);
    expect(annotationProgress("arrow", ARROW_DRAW_US / 2)).toBe(0.875);
    expect(annotationProgress("arrow", ARROW_DRAW_US)).toBe(1);
    expect(annotationProgress("arrow", 10 * ARROW_DRAW_US)).toBe(1);
    expect(annotationProgress("box", 0)).toBe(1);
  });

  it("fills the rectangle between its two points, whichever way they were dragged", () => {
    expect(annotationBox({ x1: 0.6, y1: 0.4, x2: 0.2, y2: 0.1 })).toEqual({
      x: 0.2,
      y: 0.1,
      width: 0.39999999999999997,
      height: 0.30000000000000004,
    });
  });
});
