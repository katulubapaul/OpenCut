import { ease } from "@opencut/motion";
import { describe, expect, it } from "vitest";

import {
  composeAt,
  mediaLayersOf,
  transitionWindows,
  type TransitionLayer,
} from "./composition.js";
import { drawComposition, type DrawableFrame, type TransitionDrawing } from "./compositor.js";
import type { ProjectSnapshotV1, TransitionV1 } from "./contract-types.js";
import { cutSnapshot, recordingContext } from "./test-support.js";

const wipe: TransitionV1 = {
  id: "t1",
  kind: "wipe_left",
  fromClipId: "first",
  toClipId: "second",
  durationUs: 1_000_000,
  easing: "linear",
  audioCrossfade: true,
};

function transitionAt(snapshot: ProjectSnapshotV1, timeUs: number): TransitionLayer {
  const layer = composeAt(snapshot, timeUs).layers.find((each) => each.kind === "transition");
  if (layer?.kind !== "transition") throw new Error(`No Transition at ${String(timeUs)}`);
  return layer;
}

describe("Transition windows", () => {
  it("centres a Transition on its Cut and puts fades at the Clip's edge", () => {
    const snapshot = cutSnapshot([wipe]);
    const track = snapshot.variants[snapshot.activeVariantId]?.tracks.find(
      (each) => each.id === "video-a",
    );
    if (track === undefined) throw new Error("No track");
    expect(transitionWindows(track).map((w) => [w.startUs, w.endUs])).toEqual([
      [1_500_000, 2_500_000],
    ]);
    const fades = {
      ...track,
      transitions: [
        { ...wipe, id: "in", fromClipId: null, toClipId: "first", durationUs: 400_000 },
        { ...wipe, id: "out", fromClipId: "second", toClipId: null, durationUs: 600_000 },
      ],
    };
    expect(transitionWindows(fades).map((w) => [w.transition.id, w.startUs, w.endUs])).toEqual([
      ["in", 0, 400_000],
      ["out", 3_400_000, 4_000_000],
    ]);
  });
});

describe("composeAt with Transitions", () => {
  it("replaces both Clips with one Transition layer over its window, half-open", () => {
    const snapshot = cutSnapshot([wipe]);
    expect(composeAt(snapshot, 1_499_999).layers[0]).toMatchObject({ clipId: "first" });
    expect(transitionAt(snapshot, 1_500_000)).toMatchObject({
      xfade: "wipeleft",
      progress: 0,
      background: "black",
      from: { clipId: "first", sourceTimeUs: 2_500_000 },
      // The incoming Clip shows its Handle: half a second before its source start.
      to: { clipId: "second", sourceTimeUs: 2_500_000 },
    });
    // After the Cut, the outgoing Clip continues into its Handle.
    expect(transitionAt(snapshot, 2_250_000)).toMatchObject({
      progress: 0.75,
      from: { clipId: "first", sourceTimeUs: 3_250_000 },
      to: { clipId: "second", sourceTimeUs: 3_250_000 },
    });
    expect(composeAt(snapshot, 2_500_000).layers[0]).toMatchObject({ clipId: "second" });
    // One layer for the Transition, not one per Clip; the logo and caption stay above.
    expect(composeAt(snapshot, 1_600_000).layers.map((layer) => layer.kind)).toEqual([
      "transition",
      "image",
      "caption",
    ]);
  });

  it("lists both sides as media layers so both stay live", () => {
    const composition = composeAt(cutSnapshot([wipe]), 2_000_000);
    expect(mediaLayersOf(composition).map((layer) => layer.clipId)).toEqual([
      "first",
      "second",
      "logo",
    ]);
  });

  it("eases picture progress but blends sound linearly", () => {
    const snapshot = cutSnapshot([{ ...wipe, easing: "ease_in" }]);
    expect(transitionAt(snapshot, 1_750_000).progress).toBeCloseTo(ease("ease_in", 0.25), 12);
    const gains = composeAt(snapshot, 1_750_000)
      .audio.filter((voice) => voice.trackId === "video-a")
      .map((voice) => [voice.clipId, voice.gain]);
    expect(gains).toEqual([
      ["first", 0.8 * 0.75],
      ["second", 0.8 * 0.25],
    ]);
  });

  it("holds progress within 0 to 1 for easings that overshoot, as FFmpeg does", () => {
    for (const easing of ["back", "elastic", "bounce"] as const) {
      const snapshot = cutSnapshot([{ ...wipe, easing }]);
      for (let timeUs = 1_500_000; timeUs < 2_500_000; timeUs += 20_000) {
        const { progress } = transitionAt(snapshot, timeUs);
        expect(progress).toBeGreaterThanOrEqual(0);
        expect(progress).toBeLessThanOrEqual(1);
      }
    }
    // Elastic overshoots past 1 at 15% of the way (ease = 1.35), held at 1.
    expect(transitionAt(cutSnapshot([{ ...wipe, easing: "elastic" }]), 1_650_000).progress).toBe(1);
  });

  it("switches sound at the Cut without an audio crossfade", () => {
    const snapshot = cutSnapshot([{ ...wipe, audioCrossfade: false }]);
    const voices = (timeUs: number) =>
      composeAt(snapshot, timeUs)
        .audio.filter((voice) => voice.trackId === "video-a")
        .map((voice) => [voice.clipId, voice.gain]);
    expect(voices(1_900_000)).toEqual([["first", 0.8]]);
    expect(voices(2_000_000)).toEqual([["second", 0.8]]);
  });

  it("fades in from black on the bottom Track and to transparent above", () => {
    const fadeIn = { ...wipe, kind: "fade", fromClipId: null, toClipId: "first" };
    const bottom = transitionAt(cutSnapshot([fadeIn]), 250_000);
    expect(bottom).toMatchObject({ from: null, to: { clipId: "first" }, background: "black" });
    expect(bottom.progress).toBe(0.25);
    const sound = composeAt(cutSnapshot([fadeIn]), 250_000).audio.find(
      (voice) => voice.clipId === "first",
    );
    expect(sound?.gain).toBeCloseTo(0.8 * 0.25, 12);

    const logoFade = cutSnapshot([], (tracks) =>
      tracks.map((track) =>
        track.id === "graphic-b"
          ? {
              ...track,
              transitions: [
                { ...wipe, id: "lo", fromClipId: "logo", toClipId: null, kind: "fade" },
              ],
            }
          : track,
      ),
    );
    expect(transitionAt(logoFade, 2_500_000)).toMatchObject({
      from: { clipId: "logo" },
      to: null,
      background: "transparent",
      progress: 0.5,
    });
  });

  it("keeps black for the lowest picture Track when an audio Track is below it", () => {
    const fadeIn = { ...wipe, kind: "fade", fromClipId: null, toClipId: "first" };
    const snapshot = cutSnapshot([fadeIn], (tracks) =>
      tracks.map((track) =>
        track.id === "audio-d"
          ? { ...track, order: 0 }
          : track.kind === "audio"
            ? track
            : { ...track, order: track.order + 1 },
      ),
    );
    expect(transitionAt(snapshot, 100_000).background).toBe("black");
  });
});

describe("drawing Transitions", () => {
  const frame = (name: string): DrawableFrame => ({ image: name, width: 1280, height: 720 });
  const frameFor = (layer: { clipId: string }) => frame(`${layer.clipId}-frame`);

  /** A context that records the alpha each image is drawn with. */
  function alphaContext() {
    const context = recordingContext();
    const drawn: [unknown, number][] = [];
    const target = Object.assign(context, {
      globalAlpha: 1,
      clearRect: () => undefined,
    });
    const draw = target.drawImage;
    target.drawImage = (...args: Parameters<typeof draw>) => {
      drawn.push([args[0], target.globalAlpha]);
      draw(...args);
    };
    return { context: target, drawn };
  }

  it("draws a dissolve without WebGL", () => {
    const { context, drawn } = alphaContext();
    const composition = composeAt(cutSnapshot([wipe]), 2_250_000);
    drawComposition(
      context,
      { ...composition, layers: composition.layers.slice(0, 1) },
      {
        scale: 0.5,
        frameFor,
      },
    );
    expect(drawn).toEqual([
      ["first-frame", 1],
      ["second-frame", 0.75],
    ]);
    expect(context.globalAlpha).toBe(1);
  });

  it("blends both sides with the xfade transition and FFmpeg's progress", () => {
    const { context, drawn } = alphaContext();
    const surfaces = [alphaContext(), alphaContext()];
    const blends: unknown[] = [];
    const transitions: TransitionDrawing = {
      surface: (slot) => ({
        context: surfaces[slot]?.context ?? context,
        image: `surface-${String(slot)}`,
      }),
      blend: (input) => {
        blends.push(input);
        return "blended";
      },
    };
    const composition = composeAt(cutSnapshot([wipe]), 2_250_000);
    drawComposition(
      context,
      { ...composition, layers: composition.layers.slice(0, 1) },
      {
        scale: 0.5,
        frameFor,
        transitions,
      },
    );
    expect(blends).toEqual([
      {
        xfade: "wipeleft",
        ffmpegProgress: 0.25,
        from: "surface-0",
        to: "surface-1",
        width: 960,
        height: 540,
        alpha: false,
      },
    ]);
    expect(surfaces[0]?.drawn).toEqual([["first-frame", 1]]);
    expect(surfaces[1]?.drawn).toEqual([["second-frame", 1]]);
    // Each side is painted over black on the bottom Track.
    expect(surfaces[0]?.context.calls.find((call) => call.op === "fillRect")?.args).toEqual([
      0, 0, 960, 540,
    ]);
    expect(drawn).toEqual([["blended", 1]]);
  });

  it("falls back to a dissolve when the shader cannot run", () => {
    const { context, drawn } = alphaContext();
    const surfaces = [alphaContext(), alphaContext()];
    const composition = composeAt(cutSnapshot([wipe]), 2_000_000);
    const result = drawComposition(
      context,
      { ...composition, layers: composition.layers.slice(0, 1) },
      {
        scale: 0.5,
        frameFor,
        transitions: {
          surface: (slot) => ({ context: surfaces[slot]?.context ?? context, image: slot }),
          blend: () => null,
        },
      },
    );
    expect(result.simplifiedTransitions).toBe(1);
    expect(drawn).toEqual([
      ["first-frame", 1],
      ["second-frame", 0.5],
    ]);
  });
});
