import {
  audioContextClock,
  chooseDecodePath,
  detectPreviewCapabilities,
  MediaElementRuntime,
  performanceClock,
  type Canvas2DLike,
  type DecodePath,
  type DrawableFrame,
  type FrameDecoder,
  type MonotonicClock,
  type VideoElementLike,
} from "@opencut/preview-engine";

/*
 * Browser services the Preview needs, behind one interface so tests can substitute them.
 *
 * Decode path: WebCodecs needs an MP4 demuxer that is not part of the MVP yet, so the
 * browser environment always uses media elements (`preferWebCodecs: false`). Capability
 * detection still runs, so the Preview can report what the browser supports.
 *
 * Clock: the Web Audio clock once an AudioContext is running (it needs a user gesture,
 * which pressing Play provides), otherwise the performance clock. The source changes only
 * while paused, because playback re-anchors on play.
 */

export interface PreviewRuntime {
  readonly decoder: FrameDecoder<DrawableFrame>;
  readonly live: MediaElementRuntime;
  dispose(): void;
}

export interface PreviewEnvironment {
  readonly decodePath: DecodePath | null;
  getContext(canvas: HTMLCanvasElement): Canvas2DLike | null;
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

interface AudioContextLike {
  readonly currentTime: number;
  readonly state: string;
  resume(): Promise<void>;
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

export function browserPreviewEnvironment(
  scope: Window & typeof globalThis = window,
): PreviewEnvironment {
  const capabilities = detectPreviewCapabilities(scope as unknown as Record<string, unknown>);
  const clock = new SwitchableClock(performanceClock(scope.performance));
  let audioContext: AudioContextLike | null = null;
  return {
    decodePath: chooseDecodePath(capabilities, { preferWebCodecs: false }),
    clock,
    getContext(canvas) {
      return canvas.getContext("2d") as unknown as Canvas2DLike | null;
    },
    async prepareClock() {
      if (!capabilities.webAudio) return;
      try {
        if (audioContext === null) {
          const AudioContextClass = (
            scope as unknown as { AudioContext: new () => AudioContextLike }
          ).AudioContext;
          audioContext = new AudioContextClass();
        }
        if (audioContext.state !== "running") await audioContext.resume();
        if (audioContext.state === "running") clock.use(audioContextClock(audioContext));
      } catch {
        // Keep the performance clock.
      }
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
