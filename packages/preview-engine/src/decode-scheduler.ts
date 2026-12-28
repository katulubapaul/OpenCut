import type { MediaLayer } from "./composition.js";

/*
 * Decode scheduling. Before each presented frame, the engine tells the scheduler which
 * media layers will be visible from the playhead through a short lookahead window. The
 * scheduler requests the frames it does not have, earliest deadline first, with a cap
 * on concurrent decodes. Requests that fall out of the window, as after a seek, are
 * aborted. Decoded frames live in a small cache keyed by asset and frame-aligned source
 * time; evicted frames are released.
 */

export interface FrameDecoder<Frame> {
  /** Decodes the frame of `assetId` at `sourceTimeUs`. Must reject when `signal` aborts. */
  decode(assetId: string, sourceTimeUs: number, signal: AbortSignal): Promise<Frame>;
  /** Frees a frame the scheduler no longer holds, such as `VideoFrame.close()`. */
  release?(frame: Frame): void;
}

export interface PlannedFrame {
  readonly assetId: string;
  readonly sourceTimeUs: number;
  /** Timeline time at which the frame must be ready. */
  readonly deadlineUs: number;
}

export interface DecodeSchedulerOptions<Frame> {
  readonly decoder: FrameDecoder<Frame>;
  /** Concurrent decodes. Defaults to 2. */
  readonly maxInFlight?: number;
  /** Source times are aligned to this interval. Defaults to one frame at 30 fps. */
  readonly frameIntervalUs?: number;
  /** Decoded frames kept. Defaults to 48. */
  readonly cacheSize?: number;
  readonly onError?: (error: unknown, frame: PlannedFrame) => void;
  /** Called after a decoded frame enters the cache, so a paused Preview can redraw. */
  readonly onFrameReady?: (frame: PlannedFrame) => void;
}

interface InFlight {
  readonly controller: AbortController;
  readonly deadlineUs: number;
}

export const DEFAULT_FRAME_INTERVAL_US = 33_333;
/** How far ahead of the playhead frames are requested during playback. */
export const DEFAULT_LOOKAHEAD_US = 500_000;

export function frameKey(assetId: string, alignedSourceUs: number): string {
  return `${assetId}\u0000${String(alignedSourceUs)}`;
}

/**
 * Plans the frames needed from `timeUs` up to `timeUs + lookaheadUs`. `layersAt` returns
 * the media layers visible at a Timeline time. Images need only one frame.
 */
export function planFrames(
  layersAt: (timeUs: number) => readonly MediaLayer[],
  timeUs: number,
  lookaheadUs: number,
  frameIntervalUs: number = DEFAULT_FRAME_INTERVAL_US,
): PlannedFrame[] {
  const planned = new Map<string, PlannedFrame>();
  for (let at = timeUs; at <= timeUs + lookaheadUs; at += frameIntervalUs) {
    for (const layer of layersAt(at)) {
      if (!layer.available) continue;
      const sourceTimeUs =
        layer.kind === "image" ? 0 : alignToFrame(layer.sourceTimeUs, frameIntervalUs);
      const key = frameKey(layer.assetId, sourceTimeUs);
      if (!planned.has(key)) {
        planned.set(key, { assetId: layer.assetId, sourceTimeUs, deadlineUs: at });
      }
    }
  }
  return [...planned.values()].sort((a, b) => a.deadlineUs - b.deadlineUs);
}

export function alignToFrame(sourceTimeUs: number, frameIntervalUs: number): number {
  return Math.floor(sourceTimeUs / frameIntervalUs) * frameIntervalUs;
}

export class DecodeScheduler<Frame> {
  readonly #decoder: FrameDecoder<Frame>;
  readonly #maxInFlight: number;
  readonly #frameIntervalUs: number;
  readonly #cacheSize: number;
  readonly #onError: ((error: unknown, frame: PlannedFrame) => void) | undefined;
  readonly #onFrameReady: ((frame: PlannedFrame) => void) | undefined;
  readonly #cache = new Map<string, Frame>();
  readonly #inFlight = new Map<string, InFlight>();
  #pending: PlannedFrame[] = [];
  #disposed = false;

  public constructor(options: DecodeSchedulerOptions<Frame>) {
    this.#decoder = options.decoder;
    this.#maxInFlight = Math.max(1, options.maxInFlight ?? 2);
    this.#frameIntervalUs = options.frameIntervalUs ?? DEFAULT_FRAME_INTERVAL_US;
    this.#cacheSize = Math.max(1, options.cacheSize ?? 48);
    this.#onError = options.onError;
    this.#onFrameReady = options.onFrameReady;
  }

  public get frameIntervalUs(): number {
    return this.#frameIntervalUs;
  }

  /** Replaces the wanted frames. Decodes no longer wanted are aborted. */
  public update(plan: readonly PlannedFrame[]): void {
    if (this.#disposed) return;
    const wanted = new Set(plan.map((frame) => frameKey(frame.assetId, frame.sourceTimeUs)));
    for (const [key, entry] of this.#inFlight) {
      if (!wanted.has(key)) {
        entry.controller.abort();
        this.#inFlight.delete(key);
      }
    }
    this.#pending = plan.filter((frame) => {
      const key = frameKey(frame.assetId, frame.sourceTimeUs);
      return !this.#cache.has(key) && !this.#inFlight.has(key);
    });
    this.#pump();
  }

  /** The decoded frame for a layer, if ready. */
  public frameFor(layer: Pick<MediaLayer, "assetId" | "sourceTimeUs" | "kind">): Frame | undefined {
    const sourceTimeUs =
      layer.kind === "image" ? 0 : alignToFrame(layer.sourceTimeUs, this.#frameIntervalUs);
    const key = frameKey(layer.assetId, sourceTimeUs);
    const frame = this.#cache.get(key);
    if (frame !== undefined) {
      // Refresh recency.
      this.#cache.delete(key);
      this.#cache.set(key, frame);
    }
    return frame;
  }

  public get inFlightCount(): number {
    return this.#inFlight.size;
  }

  public get pendingCount(): number {
    return this.#pending.length;
  }

  /** Drops cached frames of assets whose media changed, for example after a proxy completes. */
  public invalidateAsset(assetId: string): void {
    for (const [key, frame] of this.#cache) {
      if (key.startsWith(`${assetId}\u0000`)) {
        this.#cache.delete(key);
        this.#decoder.release?.(frame);
      }
    }
  }

  public dispose(): void {
    this.#disposed = true;
    for (const entry of this.#inFlight.values()) entry.controller.abort();
    this.#inFlight.clear();
    this.#pending = [];
    for (const frame of this.#cache.values()) this.#decoder.release?.(frame);
    this.#cache.clear();
  }

  #pump(): void {
    while (!this.#disposed && this.#inFlight.size < this.#maxInFlight) {
      const next = this.#pending.shift();
      if (next === undefined) return;
      this.#start(next);
    }
  }

  #start(frame: PlannedFrame): void {
    const key = frameKey(frame.assetId, frame.sourceTimeUs);
    const controller = new AbortController();
    this.#inFlight.set(key, { controller, deadlineUs: frame.deadlineUs });
    this.#decoder.decode(frame.assetId, frame.sourceTimeUs, controller.signal).then(
      (decoded) => {
        const current = this.#inFlight.get(key);
        if (this.#disposed || current?.controller !== controller) {
          this.#decoder.release?.(decoded);
        } else {
          this.#inFlight.delete(key);
          this.#store(key, decoded);
          this.#onFrameReady?.(frame);
        }
        this.#pump();
      },
      (error: unknown) => {
        if (this.#inFlight.get(key)?.controller === controller) this.#inFlight.delete(key);
        if (!controller.signal.aborted) this.#onError?.(error, frame);
        this.#pump();
      },
    );
  }

  #store(key: string, frame: Frame): void {
    const previous = this.#cache.get(key);
    if (previous !== undefined && previous !== frame) this.#decoder.release?.(previous);
    this.#cache.delete(key);
    this.#cache.set(key, frame);
    while (this.#cache.size > this.#cacheSize) {
      const oldest = this.#cache.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.#cache.get(oldest);
      this.#cache.delete(oldest);
      if (evicted !== undefined) this.#decoder.release?.(evicted);
    }
  }
}
