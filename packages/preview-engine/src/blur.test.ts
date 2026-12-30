import { describe, expect, it } from "vitest";

import type { PreviewComposition } from "./composition.js";
import { drawComposition, type Canvas2DLike } from "./compositor.js";

function recorder() {
  const calls: string[] = [];
  const context: Canvas2DLike = {
    fillStyle: "",
    font: "",
    textAlign: "",
    textBaseline: "",
    filter: "none",
    canvas: { id: "canvas" },
    save: () => calls.push("save"),
    restore: () => calls.push("restore"),
    setTransform: (a, _b, _c, d) => calls.push(`transform ${String(a)} ${String(d)}`),
    translate: () => undefined,
    rotate: () => undefined,
    fillRect: () => undefined,
    beginPath: () => calls.push("path"),
    rect: (x, y, w, h) => calls.push(`rect ${[x, y, w, h].join(" ")}`),
    ellipse: (x, y, rx, ry) => calls.push(`ellipse ${[x, y, rx, ry].join(" ")}`),
    clip: () => calls.push("clip"),
    drawImage: (image, sx, sy, sw, sh) =>
      calls.push(`draw ${(image as { id?: string }).id ?? "?"} ${[sx, sy, sw, sh].join(" ")}`),
    fillText: () => undefined,
    measureText: () => ({ width: 0 }),
  };
  Object.defineProperty(context, "filter", {
    get: () => "none",
    set: (value: string) => calls.push(`filter ${value}`),
  });
  return { context, calls };
}

const composition = (shape: "rectangle" | "ellipse"): PreviewComposition => ({
  variantId: "v",
  timeUs: 0,
  durationUs: 1,
  canvas: { width: 1920, height: 1080 },
  layers: [
    {
      kind: "blur",
      trackId: "g",
      clipId: "b",
      index: 0,
      shape,
      region: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
      strengthPx: 20,
    },
  ],
  audio: [],
});

describe("blur in the Preview", () => {
  it("blurs what is drawn inside the region, reading only the region and the blur's reach", () => {
    const { context, calls } = recorder();
    drawComposition(context, composition("rectangle"), { scale: 0.5 } as never);
    // At half quality: the region 480-1440 x 270-810 is 240-720 x 135-405, sigma 10.
    expect(calls.slice(-8)).toEqual([
      "save",
      "transform 1 1",
      "path",
      "rect 240 135 480 270",
      "clip",
      "filter blur(10.00px)",
      "draw canvas 210 105 540 330",
      "restore",
    ]);
  });

  it("clips an oval to an ellipse", () => {
    const { context, calls } = recorder();
    drawComposition(context, composition("ellipse"), { scale: 1 } as never);
    expect(calls).toContain("ellipse 960 540 480 270");
  });
});
