import type { Canvas2DLike, DrawableFrame, PreviewComposition } from "@opencut/preview-engine";

import type { PreviewEnvironment } from "../preview/preview-environment.js";

/** A Preview environment with a manual clock and frame queue, and a recording canvas. */
export function fakePreviewEnvironment() {
  const clock = { timeUs: 0, nowUs: () => clock.timeUs };
  const frames: (() => void)[] = [];
  const drawn: { op: string; value: unknown }[] = [];
  const syncs: { timeUs: number; playing: boolean }[] = [];
  const decodes: string[] = [];
  const context: Canvas2DLike = {
    fillStyle: "",
    font: "",
    textAlign: "",
    textBaseline: "",
    save: () => undefined,
    restore: () => undefined,
    setTransform: () => undefined,
    translate: () => undefined,
    rotate: () => undefined,
    fillRect: () => undefined,
    drawImage: (image) => drawn.push({ op: "image", value: image }),
    fillText: (text) => drawn.push({ op: "text", value: text }),
    measureText: (text) => ({ width: text.length * 20 }),
  };
  let preparedClock = 0;
  const environment: PreviewEnvironment = {
    decodePath: "media-element",
    clock,
    getContext: () => context,
    prepareClock: () => {
      preparedClock += 1;
      return Promise.resolve();
    },
    requestFrame: (callback) => frames.push(callback),
    cancelFrame: () => {
      frames.length = 0;
    },
    createRuntime: ({ resolveMediaUrl }) => ({
      decoder: {
        async decode(assetId, sourceTimeUs) {
          const url = await resolveMediaUrl(assetId);
          decodes.push(`${String(url)}@${String(sourceTimeUs)}`);
          return {
            image: `${assetId}@${String(sourceTimeUs)}`,
            width: 1920,
            height: 1080,
          } as DrawableFrame;
        },
      },
      live: {
        liveFrame: (): undefined => undefined,
        syncPlayback: (composition: PreviewComposition, playing: boolean) =>
          syncs.push({ timeUs: composition.timeUs, playing }),
        dispose: () => undefined,
      } as never,
      dispose: () => undefined,
    }),
  };
  return {
    environment,
    clock,
    frames,
    drawn,
    syncs,
    decodes,
    preparedClock: () => preparedClock,
    /** Advances the clock and runs the next animation frame. */
    tick(advanceUs = 0) {
      clock.timeUs += advanceUs;
      frames.shift()?.();
    },
  };
}
