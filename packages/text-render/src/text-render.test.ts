import { join } from "node:path";

import { fontRegistrations } from "@opencut/fonts";
import { FONT_FILES_DIR } from "@opencut/fonts/node";
import type { MotionState } from "@opencut/motion";
import { createCanvas, GlobalFonts } from "@napi-rs/canvas";
import { beforeAll, describe, expect, it } from "vitest";

import {
  DEFAULT_TEXT_STYLE,
  drawTextOverlay,
  layoutText,
  type TextCanvasContext,
  type TextStyle,
} from "./index.js";

const W = 640;
const H = 360;

beforeAll(() => {
  for (const { file, family } of fontRegistrations()) {
    GlobalFonts.registerFromPath(join(FONT_FILES_DIR, file), family);
  }
});

const REST: MotionState = {
  x: 0,
  y: 0,
  scale: 1,
  rotationDeg: 0,
  opacity: 1,
  blurPx: 0,
  glow: 0,
  reveal: { kind: "none" },
};

const PLAIN: TextStyle = { ...DEFAULT_TEXT_STYLE, fontSizePx: 48, shadow: null };

function render(text: string, style: TextStyle = PLAIN, motion: MotionState = REST) {
  const canvas = createCanvas(W, H);
  const context = canvas.getContext("2d") as unknown as TextCanvasContext;
  const layout = drawTextOverlay(context, { text, style, motion, canvas: { width: W, height: H } });
  const data = (
    canvas.getContext("2d") as unknown as {
      getImageData(x: number, y: number, w: number, h: number): { data: Uint8ClampedArray };
    }
  ).getImageData(0, 0, W, H).data;
  return { layout, data };
}

/** Bounding box and count of pixels that were drawn. */
function ink(data: Uint8ClampedArray) {
  let count = 0;
  let left = W;
  let right = -1;
  let top = H;
  let bottom = -1;
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      if ((data[(y * W + x) * 4 + 3] ?? 0) > 32) {
        count += 1;
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
    }
  }
  return { count, left, right, top, bottom };
}

function measureContext(): TextCanvasContext {
  return createCanvas(W, H).getContext("2d") as unknown as TextCanvasContext;
}

describe("layoutText", () => {
  it("breaks lines at spaces to fit the width, keeps explicit line breaks, and centres them", () => {
    const style = { ...PLAIN, maxWidth: 0.5 };
    const layout = layoutText(measureContext(), "Fractions are parts of a whole\nTry it", style, W);
    const texts = layout.lines.map((line) => line.text);
    // Breaks happen only between words, nothing is lost, and the explicit break is kept.
    expect(texts.join(" ").split(" ")).toEqual("Fractions are parts of a whole Try it".split(" "));
    expect(texts.at(-1)).toBe("Try it");
    expect(texts.length).toBeGreaterThanOrEqual(3);
    for (const line of layout.lines) {
      expect(line.width).toBeLessThanOrEqual(0.5 * W);
      expect(line.x).toBeCloseTo(-line.width / 2, 6);
    }
    expect(layout.height).toBeCloseTo(texts.length * 48 * 1.2);
    expect(layout.charCount).toBe(texts.join("").length);
    expect(layout.wordCount).toBe(8);
  });

  it("aligns lines left and right within the block", () => {
    const layout = layoutText(measureContext(), "A\nlonger line", { ...PLAIN, align: "right" }, W);
    const [short, long] = layout.lines;
    expect(short?.x).toBeCloseTo(layout.width / 2 - (short?.width ?? 0));
    expect(long?.x).toBeCloseTo(-layout.width / 2);
  });

  it("splits a word too long for a line", () => {
    const layout = layoutText(
      measureContext(),
      "Supercalifragilisticexpialidocious",
      { ...PLAIN, maxWidth: 0.3 },
      W,
    );
    expect(layout.lines.length).toBeGreaterThan(1);
    expect(layout.lines.map((line) => line.text).join("")).toBe(
      "Supercalifragilisticexpialidocious",
    );
  });

  it("spaces letters apart and widens the line", () => {
    const tight = layoutText(measureContext(), "Hello", PLAIN, W);
    const loose = layoutText(measureContext(), "Hello", { ...PLAIN, letterSpacingPx: 10 }, W);
    expect(loose.width - tight.width).toBeCloseTo(40, 0);
  });
});

describe("drawTextOverlay", () => {
  it("draws the text centred and the same every time", () => {
    const first = render("Lesson 1");
    const box = ink(first.data);
    expect(box.count).toBeGreaterThan(500);
    expect(Math.abs((box.left + box.right) / 2 - W / 2)).toBeLessThan(4);
    expect(Math.abs((box.top + box.bottom) / 2 - H / 2)).toBeLessThan(8);
    expect(Buffer.from(render("Lesson 1").data).equals(Buffer.from(first.data))).toBe(true);
  });

  it("uses the chosen font, weight, and italic", () => {
    // Upright and italic draw different letters, and heavy Montserrat is bold, not thin.
    const upright = render("Title", { ...PLAIN, fontId: "montserrat", fontWeight: 900 }).data;
    const slanted = render("Title", {
      ...PLAIN,
      fontId: "montserrat",
      fontWeight: 900,
      italic: true,
    }).data;
    expect(Buffer.from(upright).equals(Buffer.from(slanted))).toBe(false);
    const thin = ink(
      render("Title", { ...PLAIN, fontId: "montserrat", fontWeight: 100 }).data,
    ).count;
    expect(ink(upright).count).toBeGreaterThan(thin * 2);
    const regular = ink(render("Weight", { ...PLAIN, fontWeight: 400 }).data).count;
    const heavy = ink(render("Weight", { ...PLAIN, fontWeight: 900 }).data).count;
    expect(heavy).toBeGreaterThan(regular * 1.3);
    const mono = render("iiii", { ...PLAIN, fontId: "jetbrains_mono" }).layout.width;
    const sans = render("iiii", PLAIN).layout.width;
    expect(mono).toBeGreaterThan(sans);
  });

  it("moves, scales, rotates, and fades with the motion state", () => {
    const moved = ink(render("Move", PLAIN, { ...REST, x: 0.25 }).data);
    expect((moved.left + moved.right) / 2).toBeCloseTo(W * 0.75, -1);
    const small = ink(render("Move", PLAIN, { ...REST, scale: 0.5 }).data);
    const normal = ink(render("Move").data);
    expect(small.right - small.left).toBeLessThan((normal.right - normal.left) * 0.6);
    const turned = ink(render("Move", PLAIN, { ...REST, rotationDeg: 90 }).data);
    expect(turned.bottom - turned.top).toBeGreaterThan(turned.right - turned.left);
    expect(ink(render("Move", PLAIN, { ...REST, opacity: 0 }).data).count).toBe(0);
  });

  it("draws a background box, outline, and shadow", () => {
    const boxed = render("Box", {
      ...PLAIN,
      color: "#000000",
      box: { color: "#ff0000", paddingPx: 20, radiusPx: 12 },
    });
    const centre = (H / 2) * W + W / 2;
    // Corner of the box (inside its padding) is red.
    const area = ink(boxed.data);
    const corner = ((area.top + 14) * W + area.left + 14) * 4;
    expect([boxed.data[corner], boxed.data[corner + 1], boxed.data[corner + 3]]).toEqual([
      255, 0, 255,
    ]);
    expect(centre).toBeGreaterThan(0);
    const outlined = ink(
      render("Edge", { ...PLAIN, outline: { color: "#000000", widthPx: 6 } }).data,
    );
    const plain = ink(render("Edge").data);
    expect(outlined.right - outlined.left).toBeGreaterThanOrEqual(plain.right - plain.left + 10);
    const shadowed = ink(
      render("Edge", { ...PLAIN, shadow: { color: "#000000", offsetX: 0, offsetY: 20, blurPx: 0 } })
        .data,
    );
    expect(shadowed.bottom).toBeGreaterThanOrEqual(plain.bottom + 18);
  });

  it("reveals letters, words, a wipe, and rising letters", () => {
    const full = ink(render("One two three").data).count;
    const half = ink(
      render("One two three", PLAIN, { ...REST, reveal: { kind: "chars", progress: 0.3 } }).data,
    ).count;
    expect(half).toBeGreaterThan(0);
    expect(half).toBeLessThan(full * 0.5);
    const words = ink(
      render("One two three", PLAIN, { ...REST, reveal: { kind: "words", progress: 0.34 } }).data,
    );
    const one = ink(render("One").data);
    expect(words.right - words.left).toBeCloseTo(one.right - one.left, -1);
    const wiped = ink(
      render("One two three", PLAIN, { ...REST, reveal: { kind: "wipe", progress: 0.5 } }).data,
    );
    expect(wiped.right).toBeLessThan(W / 2 + 10);
    expect(
      ink(render("Rise", PLAIN, { ...REST, reveal: { kind: "rise", progress: 0 } }).data).count,
    ).toBe(0);
    expect(
      ink(render("Rise", PLAIN, { ...REST, reveal: { kind: "rise", progress: 1 } }).data).count,
    ).toBe(ink(render("Rise").data).count);
  });

  it("blurs and glows", () => {
    const sharp = ink(render("Glow").data);
    const blurred = ink(render("Glow", PLAIN, { ...REST, blurPx: 8 }).data);
    expect(blurred.right - blurred.left).toBeGreaterThan(sharp.right - sharp.left);
    const glowing = ink(render("Glow", PLAIN, { ...REST, glow: 1 }).data);
    expect(glowing.count).toBeGreaterThan(sharp.count);
  });
});
