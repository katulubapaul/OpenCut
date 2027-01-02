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
    // Every character is 10 px wide.
    measureText: (text) => ({ width: text.length * 10 }),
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

  it("draws a shortcut's key caps centred in the frame, joined by plus signs", () => {
    const { context, calls } = recorder();
    const keys = layer("keys");
    drawAnnotation(
      context,
      { ...keys, annotation: { ...keys.annotation, label: "Ctrl+C" } },
      canvas,
    );
    // The frame is 270 px high: a 38 px pad around 194 px caps. "Ctrl" (40 px of text)
    // fits a square cap; with a 80 px "+" between, the bar is 544 px wide, centred on 960.
    expect(calls.filter((call) => call.startsWith("text"))).toEqual([
      "text Ctrl 823 672",
      "text + 960 675",
      "text C 1097 672",
    ]);
    // The dark bar, then each cap's darker side (14 px lower) and its face.
    expect(calls.filter((call) => call.startsWith("roundRect"))).toEqual([
      "roundRect 688 540 544 270 59",
      "roundRect 726 591 194 181 35",
      "roundRect 726 578 194 181 35",
      "roundRect 1000 591 194 181 35",
      "roundRect 1000 578 194 181 35",
    ]);
    // Red caps get white letters.
    expect(context.fillStyle).toBe("#ffffff");
  });

  it("draws nothing for a shortcut without keys, and a click as a dot and a ripple", () => {
    const empty = recorder();
    drawAnnotation(
      empty.context,
      { ...layer("keys"), annotation: { ...layer("keys").annotation, label: " " } },
      canvas,
    );
    expect(empty.calls).toEqual(["save", "path", "restore"]);
    const ripple = recorder();
    drawAnnotation(ripple.context, layer("click", 0.5), canvas);
    // A ring halfway out (25% + 75% x 0.5 of the 135 px radius), then the dot.
    expect(ripple.calls.slice(1, -1)).toEqual([
      "path",
      "path",
      "arc 960 675 84",
      "stroke",
      "path",
      "arc 960 675 27",
      "fill",
      "stroke",
    ]);
    const done = recorder();
    drawAnnotation(done.context, layer("click", 1), canvas);
    expect(done.calls.filter((call) => call.startsWith("arc"))).toEqual(["arc 960 675 27"]);
  });

  it("draws code on a panel, sized to fit, with line numbers and a highlighted line", () => {
    const { context, calls } = recorder();
    const fills: string[] = [];
    const base = layer("code");
    const code = {
      text: "x = 1\nprint(x)",
      language: "python" as const,
      highlightLines: [2],
      theme: "dark" as const,
      lineNumbers: true,
    };
    const spy = new Proxy(context, {
      set(target, key, value) {
        if (key === "fillStyle") fills.push(String(value));
        return Reflect.set(target, key, value);
      },
    });
    drawAnnotation(spy, { ...base, annotation: { ...base.annotation, code } }, canvas);
    // 2 lines in 270 px: 270 / (2 x 1.5 + 1.8) = 56 px, above the 44 px most, so 44 px:
    // 39.6 px of padding, lines 66 px apart. (The test context's characters are 10 px
    // wide at any size.) The line numbers' gutter is "000", 30 px.
    const text = calls.filter((call) => call.startsWith("text"));
    expect(text.slice(0, 4)).toEqual([
      // Line 1's number, then "x" (spaces are skipped), "=", "1".
      "text 1 506 613",
      "text x 550 613",
      "text = 570 613",
      "text 1 590 613",
    ]);
    // The panel, then line 2's band across it and the bar at its left.
    expect(calls.filter((call) => call.startsWith("rect") || call.startsWith("roundRect"))).toEqual(
      ["roundRect 480 540 960 211 18", "rect 480 646 960 66", "rect 480 646 7 66"],
    );
    // The annotation colour is set first; then the panel, the line number and "x".
    expect(fills.slice(0, 4)).toEqual(["#ff0000", "#1e1f29", "#6b7089", "#e6e6ef"]);
    // The highlight band, and "print", a Python keyword here.
    expect(fills).toContain("#ff0000");
    expect(fills).toContain("#c792ea");
  });

  it("draws no code for a code callout without any", () => {
    const { context, calls } = recorder();
    drawAnnotation(context, layer("code"), canvas);
    expect(calls).toEqual(["save", "path", "restore"]);
  });

  it("draws a quiz card, lighting the right answer once it is revealed", () => {
    const quiz = {
      ...layer("card"),
      annotation: {
        ...layer("card").annotation,
        x1: 0,
        y1: 0,
        x2: 1,
        y2: 1,
        card: { kind: "quiz" as const, title: "Which is half?", items: ["1/3", "2/4"], answer: 1 },
      },
    };
    const draw = (revealed: boolean) => {
      const { context, calls } = recorder();
      const fills: string[] = [];
      const spy = new Proxy(context, {
        set(target, key, value) {
          if (key === "fillStyle") fills.push(String(value));
          return Reflect.set(target, key, value);
        },
      });
      drawAnnotation(
        spy,
        { ...quiz, cardState: { secondsLeft: null, remaining: 1, revealed } },
        canvas,
      );
      return { calls, fills };
    };
    const before = draw(false);
    const texts = (calls: string[]) =>
      calls.filter((call) => call.startsWith("text")).map((call) => call.split(" ")[1]);
    expect(texts(before.calls)).toEqual(["QUIZ", "Which", "A", "1/3", "B", "2/4"]);
    const after = draw(true);
    // The right answer's box is filled in the card's colour, and it gets a tick.
    const accent = (fills: string[]) => fills.filter((fill) => fill === "#ff0000").length;
    expect(accent(after.fills)).toBe(accent(before.fills) + 1);
    expect(after.calls.filter((call) => call === "stroke")).toHaveLength(1);
    expect(before.calls.filter((call) => call === "stroke")).toHaveLength(0);
  });

  it("draws a pause card's countdown", () => {
    const pause = {
      ...layer("card"),
      annotation: {
        ...layer("card").annotation,
        x1: 0,
        y1: 0,
        x2: 1,
        y2: 1,
        card: { kind: "pause" as const, title: "Try it", items: ["Simplify 4/8"], answer: null },
      },
      cardState: { secondsLeft: 7, remaining: 0.7, revealed: false },
    };
    const { context, calls } = recorder();
    drawAnnotation(context, pause, canvas);
    expect(
      calls.filter((call) => call.startsWith("text")).map((call) => call.split(" ")[1]),
    ).toEqual(["PAUSE", "Try", "Simplify", "7"]);
    // The ring's track, then the part left.
    expect(calls.filter((call) => call.startsWith("arc"))).toHaveLength(2);
  });
});
