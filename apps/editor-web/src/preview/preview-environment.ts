import { fontRegistrations } from "@opencut/fonts";
import {
  chooseDecodePath,
  createWebGlTransitionDrawing,
  detectPreviewCapabilities,
  MediaElementRuntime,
  performanceClock,
  type Canvas2DLike,
  type DecodePath,
  type DrawableFrame,
  type FrameDecoder,
  type MonotonicClock,
  type TransitionDrawing,
  type VideoElementLike,
} from "@opencut/preview-engine";

/*
 * Browser services the Preview needs, behind one interface so tests can substitute them.
 *
 * Decode path: WebCodecs needs an MP4 demuxer that is not part of the MVP yet, so the
 * browser environment always uses media elements (`preferWebCodecs: false`). Capability
 * detection still runs, so the Preview can report what the browser supports.
 *
 * Clock: the performance clock. While playing, the leading media element sets Timeline
 * time (see MediaElementRuntime), and the clock only carries time between its readings
 * and through parts with no media.
 */

export interface PreviewRuntime {
  readonly decoder: FrameDecoder<DrawableFrame>;
  readonly live: MediaElementRuntime;
  dispose(): void;
}

export interface PreviewEnvironment {
  readonly decodePath: DecodePath | null;
  getContext(canvas: HTMLCanvasElement): Canvas2DLike | null;
  /** Draws Transitions with WebGL; without it the Preview shows them as dissolves. */
  readonly transitions?: TransitionDrawing;
  /**
   * Loads the Bundled Fonts for Text Overlays (the files export uses too). Resolves when
   * they are ready, so the Preview can redraw text that was drawn before them.
   */
  loadFonts?(): Promise<void>;
  readonly clock: MonotonicClock;
  /** Called on Play, before playback starts. */
  prepareClock(): Promise<void>;
  requestFrame(callback: () => void): unknown;
  cancelFrame(handle: unknown): void;
  createRuntime(options: {
    readonly resolveMediaUrl: (assetId: string) => Promise<string | null>;
    readonly assetKind: (assetId: string) => string | undefined;
  }): PreviewRuntime;
}

/** A clock that can switch from the performance clock to the Web Audio clock. */
class SwitchableClock implements MonotonicClock {
  #source: MonotonicClock;
  public constructor(initial: MonotonicClock) {
    this.#source = initial;
  }
  public use(source: MonotonicClock): void {
    this.#source = source;
  }
  public nowUs(): number {
    return this.#source.nowUs();
  }
}

/** Decodes still images once with `createImageBitmap`; videos go to the media runtime. */
function withImageDecoding(
  runtime: MediaElementRuntime,
  options: Parameters<PreviewEnvironment["createRuntime"]>[0],
): FrameDecoder<DrawableFrame> {
  const images = new Map<string, Promise<ImageBitmap>>();
  return {
    async decode(assetId, sourceTimeUs, signal) {
      if (options.assetKind(assetId) !== "image") {
        return runtime.decode(assetId, sourceTimeUs, signal);
      }
      let bitmap = images.get(assetId);
      if (bitmap === undefined) {
        bitmap = (async () => {
          const url = await options.resolveMediaUrl(assetId);
          if (url === null) throw new Error("The image cannot be loaded.");
          const response = await fetch(url, { credentials: "omit" });
          if (!response.ok) throw new Error("The image cannot be loaded.");
          return createImageBitmap(await response.blob());
        })();
        images.set(assetId, bitmap);
        bitmap.catch(() => images.delete(assetId));
      }
      const image = await bitmap;
      // Images are shared between frames, so they are not released per frame.
      return { image, width: image.width, height: image.height, shared: true } as DrawableFrame;
    },
    release(frame) {
      if ((frame as { shared?: boolean }).shared === true) return;
      runtime.release(frame);
    },
  };
}

/** Loads each Bundled Font once per document, from the Local Service. */
const loadedFonts = new WeakMap<Document, Promise<void>>();

function loadBundledFonts(scope: Window & typeof globalThis): Promise<void> {
  const existing = loadedFonts.get(scope.document);
  if (existing !== undefined) return existing;
  const loading = Promise.all(
    fontRegistrations().map(async ({ file, family, weights }) => {
      const face = new scope.FontFace(family, `url("/api/fonts/${encodeURIComponent(file)}")`, {
        weight: weights,
      });
      try {
        scope.document.fonts.add(await face.load());
      } catch {
        // A font that cannot load falls back to the browser's sans serif; the rest still load.
      }
    }),
  ).then(() => undefined);
  loadedFonts.set(scope.document, loading);
  return loading;
}

export function browserPreviewEnvironment(
  scope: Window & typeof globalThis = window,
): PreviewEnvironment {
  const capabilities = detectPreviewCapabilities(scope as unknown as Record<string, unknown>);
  const clock = new SwitchableClock(performanceClock(scope.performance));
  return {
    decodePath: chooseDecodePath(capabilities, { preferWebCodecs: false }),
    clock,
    getContext(canvas) {
      return canvas.getContext("2d") as unknown as Canvas2DLike | null;
    },
    transitions: createWebGlTransitionDrawing({
      createCanvas: (width, height) => {
        if (typeof scope.OffscreenCanvas === "function") {
          return new scope.OffscreenCanvas(width, height);
        }
        const canvas = scope.document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        return canvas;
      },
    }),
    loadFonts: () =>
      typeof scope.FontFace === "function" ? loadBundledFonts(scope) : Promise.resolve(),
    async prepareClock() {
      // Nothing to prepare. The Web Audio clock is not used: all sound plays through the
      // media elements, which lead Timeline time while playing, and an AudioContext's
      // clock can stand still for seconds after it starts (or for good, without an audio
      // device), which froze playback. The performance clock always advances.
    },
    requestFrame: (callback) => scope.requestAnimationFrame(() => callback()),
    cancelFrame: (handle) => scope.cancelAnimationFrame(handle as number),
    createRuntime(options) {
      const live = new MediaElementRuntime({
        createElement: () => scope.document.createElement("video") as unknown as VideoElementLike,
        resolveMediaUrl: options.resolveMediaUrl,
        capture: async (element) => {
          const bitmap = await createImageBitmap(element as unknown as HTMLVideoElement);
          return { image: bitmap, width: bitmap.width, height: bitmap.height };
        },
        releaseFrame: (frame) => (frame.image as ImageBitmap).close(),
      });
      return { decoder: withImageDecoding(live, options), live, dispose: () => live.dispose() };
    },
  };
}
