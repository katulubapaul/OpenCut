import { join } from "node:path";

import { createCanvas, GlobalFonts } from "@napi-rs/canvas";
import { fontRegistrations } from "@opencut/fonts";
import { FONT_FILES_DIR } from "@opencut/fonts/node";
import { evaluateMotion } from "@opencut/motion";
import { DEFAULT_TEXT_STYLE, drawTextOverlay, type TextCanvasContext } from "@opencut/text-render";
import { beforeAll, describe, expect, it } from "vitest";

import { clipMotionAt, composeAt, type TextLayer } from "./composition.js";
import { drawComposition, type Canvas2DLike, type DrawableFrame } from "./compositor.js";
import type { ClipAnimationV1, ClipV1, ProjectSnapshotV1, TextStyleV1 } from "./contract-types.js";
import { lessonSnapshot, recordingContext } from "./test-support.js";

beforeAll(() => {
  for (const { file, family } of fontRegistrations()) {
    GlobalFonts.registerFromPath(join(FONT_FILES_DIR, file), family);
  }
});

const STYLE: TextStyleV1 = { ...DEFAULT_TEXT_STYLE, fontSizePx: 96, shadow: null };

const FADE_IN: ClipAnimationV1 = {
  in: { preset: "fade", durationUs: 1_000_000, easing: "linear" },
  out: null,
  emphasis: null,
  keyframes: [],
};

/** Changes clip `clipId` of the lesson fixture. */
function withClip(clipId: string, change: (clip: ClipV1) => ClipV1): ProjectSnapshotV1 {
  const snapshot = lessonSnapshot();
  const variant = snapshot.variants[snapshot.activeVariantId];
  if (variant === undefined) throw new Error("No variant");
  snapshot.variants[snapshot.activeVariantId] = {
    ...variant,
    tracks: variant.tracks.map((track) => ({
      ...track,
      clips: track.clips.map((clip) => (clip.id === clipId ? change(clip) : clip)),
    })),
  };
  return snapshot;
}

/** The lesson's logo (1-3 s on the graphic Track), animated. */
const animatedLogo = (animation: ClipAnimationV1 | null, opacity?: number) =>
  withClip("logo", (clip) => ({
    ...clip,
    transform: { ...identity, x: 0.25, scale: 0.5 },
    animation,
    ...(opacity === undefined ? {} : { opacity }),
  }));

const identity = {
  x: 0,
  y: 0,
  scale: 1,
  rotationDeg: 0,
  cropTop: 0,
  cropRight: 0,
  cropBottom: 0,
  cropLeft: 0,
};

/** A Text Overlay "Hello" replacing the caption (0.5-2 s), with `animation`. */
function textOverlay(animation: ClipAnimationV1 | null): ProjectSnapshotV1 {
  return withClip("cap", (clip) => ({
    ...clip,
    generatedContent: {
      type: "text",
      text: "Hello",
      style: {
        fontFamily: "sans-serif",
        fontSizePx: 40,
        color: "#fff",
        backgroundColor: null,
        align: "center",
      },
      textStyle: STYLE,
    },
    animation,
  }));
}

describe("overlay motion in the composition", () => {
  it("gives animated and faded overlays a motion state, and plain Clips none", () => {
    expect(composeAt(lessonSnapshot(), 1_500_000).layers[1]).toMatchObject({
      clipId: "logo",
      motion: null,
    });
    const halfway = composeAt(animatedLogo(FADE_IN), 1_500_000).layers[1];
    expect(halfway).toMatchObject({
      clipId: "logo",
      motion: { x: 0.25, scale: 0.5, opacity: 0.5 },
    });
    // Opacity alone is enough for a motion state.
    expect(composeAt(animatedLogo(null, 0.4), 2_000_000).layers[1]).toMatchObject({
      motion: { opacity: 0.4, reveal: { kind: "none" } },
    });
  });

  it("evaluates motion in Clip time with the shared evaluator", () => {
    const snapshot = animatedLogo(FADE_IN, 0.8);
    const clip = snapshot.variants[snapshot.activeVariantId]?.tracks
      .flatMap((track) => track.clips)
      .find((each) => each.id === "logo");
    if (clip === undefined) throw new Error("No logo");
    expect(clipMotionAt(clip, 1_250_000)).toEqual(
      evaluateMotion({
        durationUs: 2_000_000,
        timeUs: 250_000,
        base: { x: 0.25, y: 0, scale: 0.5, rotationDeg: 0, opacity: 0.8 },
        animation: FADE_IN,
      }),
    );
  });

  it("marks Text Overlays with their style and motion, and leaves captions alone", () => {
    const layer = composeAt(textOverlay(null), 1_000_000).layers.find(
      (each): each is TextLayer => each.clipId === "cap",
    );
    expect(layer).toMatchObject({ kind: "text", textStyle: STYLE, motion: { opacity: 1 } });
    expect(composeAt(lessonSnapshot(), 1_000_000).layers[2]).toMatchObject({
      kind: "caption",
      textStyle: null,
      motion: null,
    });
  });
});

describe("drawing overlays", () => {
  const logoFrame: DrawableFrame = { image: "logo-bitmap", width: 160, height: 90 };
  const frameFor = (layer: { assetId: string }) =>
    layer.assetId === "logo-image" ? logoFrame : undefined;

  /** A recording context that notes the alpha and filter each image is drawn with. */
  function effectContext() {
    const context = Object.assign(recordingContext(), {
      globalAlpha: 1,
      filter: "none",
      shadowColor: "",
      shadowBlur: 0,
    });
    const stack: { globalAlpha: number; filter: string }[] = [];
    const drawn: { image: unknown; alpha: number; filter: string }[] = [];
    context.save = () => stack.push({ globalAlpha: context.globalAlpha, filter: context.filter });
    context.restore = () => Object.assign(context, stack.pop());
    context.drawImage = (image: unknown) =>
      drawn.push({ image, alpha: context.globalAlpha, filter: context.filter });
    return { context, drawn };
  }

  it("draws an image overlay at its motion's place, opacity, and blur", () => {
    const { context, drawn } = effectContext();
    const blurIn: ClipAnimationV1 = {
      ...FADE_IN,
      in: { preset: "blur_in", durationUs: 1_000_000, easing: "linear" },
    };
    const composition = composeAt(animatedLogo(blurIn, 0.5), 1_500_000);
    const logo = composition.layers[1];
    if (logo?.kind !== "image" || logo.motion === null) throw new Error("No logo motion");
    drawComposition(context, { ...composition, layers: [logo] }, { scale: 0.5, frameFor });
    expect(drawn).toEqual([
      {
        image: "logo-bitmap",
        // Opacity 0.5, halfway through the fade in.
        alpha: 0.25,
        // Blur in canvas units, at the Preview's half scale.
        filter: `blur(${String(logo.motion.blurPx * 0.5)}px)`,
      },
    ]);
    expect(logo.motion.blurPx).toBeGreaterThan(0);
    // Placed at x = 0.25 of the width from the centre, half the canvas height tall.
    const moved = context.calls.find((call) => call.op === "translate");
    expect(moved?.args).toEqual([960 + 0.25 * 1920, 540]);
    expect(context.globalAlpha).toBe(1);
  });

  it("skips overlays that are invisible or scaled to nothing", () => {
    const { context, drawn } = effectContext();
    const pop: ClipAnimationV1 = {
      ...FADE_IN,
      in: { preset: "pop", durationUs: 1_000_000, easing: "linear" },
    };
    for (const snapshot of [animatedLogo(null, 0), animatedLogo(pop)]) {
      const composition = composeAt(snapshot, 1_000_000);
      drawComposition(
        context,
        { ...composition, layers: [composition.layers[1]!] },
        {
          scale: 1,
          frameFor,
        },
      );
    }
    expect(drawn).toEqual([]);
  });

  it("draws Text Overlays with the text renderer, the same pixels as text-render", () => {
    const snapshot = textOverlay(FADE_IN);
    const composition = composeAt(snapshot, 1_000_000);
    const layer = composition.layers.find((each) => each.clipId === "cap");
    if (layer?.kind !== "text" || layer.motion === null) throw new Error("No overlay");
    expect(layer.motion.opacity).toBeCloseTo(0.5, 9);

    const preview = createCanvas(960, 540);
    drawComposition(
      preview.getContext("2d") as unknown as Canvas2DLike,
      { ...composition, layers: [layer] },
      { scale: 0.5, frameFor },
    );
    const direct = createCanvas(960, 540);
    const context = direct.getContext("2d");
    context.fillStyle = "#000000";
    context.fillRect(0, 0, 960, 540);
    context.scale(0.5, 0.5);
    drawTextOverlay(context as unknown as TextCanvasContext, {
      text: "Hello",
      style: STYLE,
      motion: layer.motion,
      canvas: composition.canvas,
      deviceScale: 0.5,
    });
    const a = preview.getContext("2d").getImageData(0, 0, 960, 540).data;
    const b = context.getImageData(0, 0, 960, 540).data;
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
    // And something was drawn: the faded white text is grey on black.
    let brightest = 0;
    for (let index = 0; index < a.length; index += 4) brightest = Math.max(brightest, a[index]!);
    expect(brightest).toBeGreaterThan(100);
  });

  it("falls back to the plain text drawing on contexts without the text renderer's needs", () => {
    const context = recordingContext();
    const composition = composeAt(textOverlay(null), 1_000_000);
    drawComposition(context, composition, { scale: 1, frameFor });
    expect(
      context.calls.filter((call) => call.op === "fillText").map((call) => call.args[0]),
    ).toEqual(["Hello"]);
  });
});
