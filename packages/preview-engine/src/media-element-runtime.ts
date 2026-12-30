import {
  mediaLayersOf,
  type AudioVoice,
  type MediaLayer,
  type PreviewComposition,
} from "./composition.js";
import type { DrawableFrame } from "./compositor.js";
import type { FrameDecoder } from "./decode-scheduler.js";
import { syncAction } from "./playback-clock.js";

/*
 * Fallback media path with browser media elements, for browsers without WebCodecs.
 *
 * - Paused or scrubbing: one muted element per asset is seeked to each requested frame,
 *   and the frame is copied into an ImageBitmap. Seeks on one element run one at a time.
 * - Playing: each active Clip gets its own element that plays at the Clip's speed. Its
 *   picture is drawn directly and its sound is the Clip's audio.
 * - The media leads. One element, the lead (the first audible Clip, else the first
 *   video), sets Timeline time: `leadTimeUs()` reports where it is, and the engine
 *   follows it. While the lead is still loading, seeking, or waiting for data, Timeline
 *   time holds, so playback waits for the media like a video player instead of running
 *   ahead and forcing seeks that stall large files again and again.
 * - Every other element is compared with Timeline time on each presented frame. Drift
 *   beyond the A/V tolerance is removed by adjusting its playback rate, and large drift
 *   by seeking, so sound, picture, and Captions stay together. Elements are never
 *   corrected mid-seek.
 */

export interface VideoElementLike {
  src: string;
  muted: boolean;
  volume: number;
  preload: string;
  crossOrigin: string | null;
  playsInline?: boolean;
  currentTime: number;
  playbackRate: number;
  readonly seeking: boolean;
  readonly paused: boolean;
  readonly ended?: boolean;
  readonly readyState: number;
  readonly videoWidth: number;
  readonly videoHeight: number;
  play(): Promise<void>;
  pause(): void;
  removeAttribute(name: string): void;
  load(): void;
  addEventListener(type: string, listener: () => void, options?: { once?: boolean }): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface MediaElementRuntimeOptions {
  /** Creates a media element; `document.createElement("video")` in browsers. */
  readonly createElement: () => VideoElementLike;
  /** URL the browser can load for an asset, or null when the asset cannot be served. */
  readonly resolveMediaUrl: (assetId: string) => Promise<string | null>;
  /** Copies the element's current picture; `createImageBitmap` in browsers. */
  readonly capture: (element: VideoElementLike) => Promise<DrawableFrame>;
  readonly releaseFrame?: (frame: DrawableFrame) => void;
  /**
   * Sets an element's level, where 1 is the file's own and more is louder. Media elements
   * stop at 1, so browsers route louder sound through Web Audio. Without it, levels above
   * 1 play at 1.
   */
  readonly setGain?: (element: VideoElementLike, gain: number) => void;
}

/** HTMLMediaElement.HAVE_CURRENT_DATA */
const HAVE_CURRENT_DATA = 2;
/** HTMLMediaElement.HAVE_FUTURE_DATA: enough to keep playing. */
const HAVE_FUTURE_DATA = 3;

class AbortedError extends Error {
  public constructor() {
    super("The frame decode was cancelled.");
    this.name = "AbortError";
  }
}

function waitFor(
  element: VideoElementLike,
  event: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      element.removeEventListener(event, onEvent);
      element.removeEventListener("error", onError);
      signal?.removeEventListener("abort", onAbort);
    };
    const onEvent = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error("The media could not be loaded."));
    };
    const onAbort = () => {
      cleanup();
      reject(new AbortedError());
    };
    element.addEventListener(event, onEvent, { once: true });
    element.addEventListener("error", onError, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface LiveElement {
  readonly element: VideoElementLike;
  readonly assetId: string;
  ready: boolean;
  /** Source time Timeline time wanted at the latest sync, and that Timeline time. */
  wantedSourceUs: number;
  timelineUs: number;
  /** Source time per Timeline time. */
  speed: number;
  audible: boolean;
}

export class MediaElementRuntime implements FrameDecoder<DrawableFrame> {
  readonly #options: MediaElementRuntimeOptions;
  readonly #seekElements = new Map<string, Promise<VideoElementLike>>();
  readonly #seekQueues = new Map<string, Promise<unknown>>();
  readonly #live = new Map<string, LiveElement>();
  #disposed = false;

  public constructor(options: MediaElementRuntimeOptions) {
    this.#options = options;
  }

  // Frame decoding for paused Preview ------------------------------------------------

  public decode(
    assetId: string,
    sourceTimeUs: number,
    signal: AbortSignal,
  ): Promise<DrawableFrame> {
    const previous = this.#seekQueues.get(assetId) ?? Promise.resolve();
    const run = previous
      .catch(() => undefined)
      .then(async () => {
        if (signal.aborted || this.#disposed) throw new AbortedError();
        const element = await this.#seekElement(assetId);
        const target = sourceTimeUs / 1_000_000;
        if (
          Math.abs(element.currentTime - target) > 0.0005 ||
          element.readyState < HAVE_CURRENT_DATA
        ) {
          const seeked = waitFor(element, "seeked", signal);
          element.currentTime = target;
          await seeked;
        }
        if (signal.aborted) throw new AbortedError();
        return this.#options.capture(element);
      });
    this.#seekQueues.set(assetId, run);
    return run;
  }

  public release(frame: DrawableFrame): void {
    this.#options.releaseFrame?.(frame);
  }

  async #seekElement(assetId: string): Promise<VideoElementLike> {
    let pending = this.#seekElements.get(assetId);
    if (pending === undefined) {
      pending = this.#load(assetId, true);
      this.#seekElements.set(assetId, pending);
      pending.catch(() => this.#seekElements.delete(assetId));
    }
    return pending;
  }

  async #load(assetId: string, muted: boolean): Promise<VideoElementLike> {
    const url = await this.#options.resolveMediaUrl(assetId);
    if (url === null) throw new Error("The media for this asset cannot be loaded.");
    const element = this.#options.createElement();
    element.muted = muted;
    element.preload = "auto";
    element.crossOrigin = null;
    element.playsInline = true;
    const loaded = waitFor(element, "loadeddata", undefined);
    element.src = url;
    element.load();
    await loaded;
    return element;
  }

  // Live playback ---------------------------------------------------------------------

  /** Picture of a Clip's playing element, when it has one. */
  public liveFrame(layer: MediaLayer): DrawableFrame | undefined {
    const live = this.#live.get(layer.clipId);
    if (live === undefined || !live.ready || live.element.readyState < HAVE_CURRENT_DATA) {
      return undefined;
    }
    return {
      image: live.element,
      width: live.element.videoWidth,
      height: live.element.videoHeight,
    };
  }

  /**
   * Starts, corrects, and stops Clip elements for the composition being presented.
   * Called on every presented frame while playing, and once with `playing: false` to stop.
   */
  public syncPlayback(composition: PreviewComposition, playing: boolean): void {
    if (this.#disposed) return;
    const wanted = new Map<
      string,
      { assetId: string; sourceTimeUs: number; speed: number; voice: AudioVoice | null }
    >();
    if (playing) {
      for (const layer of mediaLayersOf(composition)) {
        if (layer.kind === "video" && layer.available) {
          wanted.set(layer.clipId, {
            assetId: layer.assetId,
            sourceTimeUs: layer.sourceTimeUs,
            speed: layer.speed,
            voice: null,
          });
        }
      }
      for (const voice of composition.audio) {
        if (!voice.available) continue;
        const existing = wanted.get(voice.clipId);
        wanted.set(voice.clipId, {
          assetId: voice.assetId,
          sourceTimeUs: existing?.sourceTimeUs ?? voice.sourceTimeUs,
          speed: voice.speed,
          voice,
        });
      }
    }
    const lead = this.#leadClipId(wanted);

    for (const [clipId, live] of this.#live) {
      if (!wanted.has(clipId)) {
        this.#stopLive(live);
        this.#live.delete(clipId);
      }
    }

    for (const [clipId, want] of wanted) {
      let live = this.#live.get(clipId);
      if (live === undefined || live.assetId !== want.assetId) {
        if (live !== undefined) this.#stopLive(live);
        live = this.#startLive(clipId, want.assetId, want.sourceTimeUs);
      }
      const element = live.element;
      element.muted = want.voice === null;
      const gain = Math.max(0, want.voice?.gain ?? 0);
      if (this.#options.setGain === undefined) element.volume = Math.min(1, gain);
      else this.#options.setGain(element, gain);
      live.wantedSourceUs = want.sourceTimeUs;
      live.timelineUs = composition.timeUs;
      live.speed = want.speed;
      live.audible = want.voice !== null;
      if (!live.ready) continue;
      if (element.paused && !element.ended) void element.play().catch(() => undefined);
      if (clipId === lead) {
        // The lead sets Timeline time, so it only needs its base speed.
        if (element.playbackRate !== want.speed) element.playbackRate = want.speed;
        continue;
      }
      if (element.seeking) continue;
      // Sync in Timeline time, then scale the correction to the Clip's speed.
      const action = syncAction(
        want.sourceTimeUs,
        Math.round(element.currentTime * 1_000_000),
        element.playbackRate / want.speed,
      );
      const rate = Math.round(action.playbackRate * want.speed * 1_000) / 1_000;
      if (element.playbackRate !== rate) element.playbackRate = rate;
      if (action.kind === "seek") element.currentTime = action.sourceTimeUs / 1_000_000;
    }
  }

  /** The Clip whose element leads: the first audible one, else the first video. */
  #leadClipId(wanted: ReadonlyMap<string, { voice: AudioVoice | null }>): string | null {
    let first: string | null = null;
    for (const [clipId, want] of wanted) {
      if (want.voice !== null) return clipId;
      first ??= clipId;
    }
    return first;
  }

  /**
   * Timeline time set by the lead element while playing, or null when no element leads
   * (nothing is playing, or the lead reached the end of its file). While the lead is
   * loading, seeking, or short of data, this is where it is, so Timeline time waits.
   */
  public leadTimeUs(): number | null {
    let lead: LiveElement | undefined;
    for (const live of this.#live.values()) {
      if (live.audible) {
        lead = live;
        break;
      }
      lead ??= live;
    }
    if (lead === undefined) return null;
    if (!lead.ready) return lead.timelineUs;
    const { element } = lead;
    if (element.ended === true) return null;
    const sourceUs = Math.round(element.currentTime * 1_000_000);
    if (element.seeking || element.readyState < HAVE_FUTURE_DATA) {
      // Waiting: hold where the lead is (or where it was asked to go while seeking).
      return (
        lead.timelineUs + (element.seeking ? 0 : (sourceUs - lead.wantedSourceUs) / lead.speed)
      );
    }
    return Math.round(lead.timelineUs + (sourceUs - lead.wantedSourceUs) / lead.speed);
  }

  #startLive(clipId: string, assetId: string, sourceTimeUs: number): LiveElement {
    const live: LiveElement = {
      element: this.#options.createElement(),
      assetId,
      ready: false,
      wantedSourceUs: sourceTimeUs,
      timelineUs: 0,
      speed: 1,
      audible: false,
    };
    this.#live.set(clipId, live);
    void this.#options.resolveMediaUrl(assetId).then((url) => {
      if (url === null || this.#live.get(clipId) !== live) return;
      const { element } = live;
      element.preload = "auto";
      element.playsInline = true;
      element.addEventListener(
        "loadeddata",
        () => {
          if (this.#live.get(clipId) !== live) return;
          // Start where the clock is now, not where it was when loading began.
          element.currentTime = live.wantedSourceUs / 1_000_000;
          live.ready = true;
        },
        { once: true },
      );
      element.src = url;
      element.load();
    });
    return live;
  }

  #stopLive(live: LiveElement): void {
    live.element.pause();
    live.element.removeAttribute("src");
    live.element.load();
  }

  public dispose(): void {
    this.#disposed = true;
    for (const live of this.#live.values()) this.#stopLive(live);
    this.#live.clear();
    for (const pending of this.#seekElements.values()) {
      void pending.then(
        (element) =>
          this.#stopLive({
            element,
            assetId: "",
            ready: false,
            wantedSourceUs: 0,
            timelineUs: 0,
            speed: 1,
            audible: false,
          }),
        () => undefined,
      );
    }
    this.#seekElements.clear();
  }
}
