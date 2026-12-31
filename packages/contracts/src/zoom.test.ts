import { describe, expect, it } from "vitest";

import { easeZoom, zoomViewAt } from "./zoom.js";

const settings = { center: { x: 0.25, y: 0.3 }, scale: 2, rampUs: 500_000 };

describe("zoom regions", () => {
  it("eases in, holds on the chosen point, and eases out", () => {
    expect(zoomViewAt(settings, 0, 3_000_000)).toEqual({ x: 0, y: 0, width: 1, height: 1 });
    // Holding: half the frame, centred on (0.25, 0.3).
    expect(zoomViewAt(settings, 1_500_000, 3_000_000)).toEqual({
      x: 0,
      y: 0.04999999999999999,
      width: 0.5,
      height: 0.5,
    });
    const halfway = zoomViewAt(settings, 250_000, 3_000_000);
    expect(halfway.width).toBeCloseTo(1 / 1.5, 10);
    expect(zoomViewAt(settings, 3_000_000, 3_000_000).width).toBe(1);
    // Symmetric ease out.
    expect(zoomViewAt(settings, 2_750_000, 3_000_000)).toEqual(halfway);
  });

  it("never shows anything outside the frame", () => {
    for (const center of [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
      { x: 0.9, y: 0.05 },
    ]) {
      for (const atUs of [0, 100_000, 300_000, 1_000_000]) {
        const view = zoomViewAt({ ...settings, center, scale: 4 }, atUs, 2_000_000);
        expect(view.x).toBeGreaterThanOrEqual(0);
        expect(view.y).toBeGreaterThanOrEqual(0);
        expect(view.x + view.width).toBeLessThanOrEqual(1 + 1e-12);
        expect(view.y + view.height).toBeLessThanOrEqual(1 + 1e-12);
      }
    }
  });

  it("uses at most half a short clip for each ease, and none at all when asked", () => {
    expect(zoomViewAt(settings, 400_000, 800_000).width).toBe(0.5);
    expect(zoomViewAt({ ...settings, rampUs: 0 }, 0, 800_000).width).toBe(0.5);
    expect([0, 0.25, 0.5, 0.75, 1].map(easeZoom)).toEqual([0, 0.0625, 0.5, 0.9375, 1]);
  });
});
