import type { AnnotationShape } from "@opencut/contracts";
import { describe, expect, it } from "vitest";

import type { AnnotationLayer } from "./composition.js";
import { drawAnnotation, type Canvas2DLike } from "./compositor.js";

function recorder() {
  const calls: string[] = [];
  const context: Canvas2DLike = {
    fillStyle: "",
    font: "",
    textAlign: "",
    textBaseline: "",
    globalAlpha: 1,
    save: () => calls.push("save"),
    restore: () => calls.push("restore"),
    setTransform: () => undefined,
    translate: () => undefined,
    rotate: () => undefined,
    fillRect: () => undefined,
    drawImage: () => undefined,
    fillText: (text, x, y) =>
      calls.push(`text ${text} ${String(Math.round(x))} ${String(Math.round(y))}`),
    measureText: () => ({ width: 0 }),
    beginPath: () => calls.push("path"),
    moveTo: (x, y) => calls.push(`move ${String(Math.round(x))} ${String(Math.round(y))}`),
    lineTo: (x, y) => calls.push(`line ${String(Math.round(x))} ${String(Math.round(y))}`),
    closePath: () => calls.push("close"),
    rect: (x, y, w, h) => calls.push(`rect ${[x, y, w, h].map(Math.round).join(" ")}`),
    roundRect: (x, y, w, h, r) =>
      calls.push(`roundRect ${[x, y, w, h, r].map(Math.round).join(" ")}`),
    ellipse: (x, y, rx, ry) => calls.push(`ellipse ${[x, y, rx, ry].map(Math.round).join(" ")}`),
    arc: (x, y, r) => calls.push(`arc ${[x, y, r].map(Math.round).join(" ")}`),
    stroke: () => calls.push("stroke"),
    fill: (rule) => calls.push(`fill${rule === undefined ? "" : ` ${rule}`}`),
  };
  return { context, calls };
}

const layer = (shape: AnnotationShape, progress = 1, opacity = 1): AnnotationLayer => ({
  kind: "annotation",
  trackId: "g",
  clipId: "a",
  index: 0,
  annotation: {
    shape,
    x1: 0.25,
    y1: 0.5,
    x2: 0.75,
    y2: 0.75,
    color: "#ff0000",
    strokeWidthPx: 8,
    label: "3",
  },
  progress,
  opacity,
});

const canvas = { width: 1920, height: 1080 };

describe("annotations in the Preview", () => {
  it("draws an arrow's shaft and head up to how far it has drawn", () => {
    const { context, calls } = recorder();
    drawAnnotation(context, layer("arrow", 0.5), canvas);
    // From (480, 540) halfway to (1440, 810): the tip is at (960, 675).
    expect(calls).toEqual([
      "save",
      "path",
      "move 480 540",
      // The shaft stops 0.6 of the head's length (28 px) short of the tip.
      "line 944 670",
      "stroke",
      "path",
      "move 960 675",
      // The head's corners, 28 px back from the tip and π/7 to each side.
      "line 932 680",
      "line 939 656",
      "close",
      "fill",
      "restore",
    ]);
  });

  it("draws a box, an oval, a highlight, a spotlight and a step badge", () => {
    const shapes: Record<string, string[]> = {};
    for (const shape of ["box", "circle", "highlight", "spotlight", "step"] as const) {
      const { context, calls } = recorder();
      drawAnnotation(context, layer(shape), canvas);
      shapes[shape] = calls.slice(1, -1);
    }
    expect(shapes).toEqual({
      box: ["path", "roundRect 480 540 960 270 12", "stroke"],
      circle: ["path", "ellipse 960 675 480 135", "stroke"],
      highlight: ["path", "roundRect 480 540 960 270 8", "fill"],
      spotlight: ["path", "rect 0 0 1920 1080", "ellipse 960 675 480 135", "fill evenodd"],
      step: ["path", "arc 960 675 135", "fill", "text 3 960 682"],
    });
  });

  it("draws nothing when invisible, and keeps the context's opacity", () => {
    const { context, calls } = recorder();
    drawAnnotation(context, layer("box", 1, 0), canvas);
    expect(calls).toEqual([]);
    context.globalAlpha = 0.5;
    drawAnnotation(context, layer("box", 1, 0.5), canvas);
    expect(context.globalAlpha).toBe(0.5);
  });
});
