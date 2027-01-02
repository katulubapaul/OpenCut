import type { ProjectSnapshotV1 } from "./contract-types.js";
import {
  composeAt,
  mediaLayersOf,
  QUALITY_SCALE,
  type MediaLayer,
  type PreviewComposition,
  type PreviewQuality,
} from "./composition.js";
import {
  drawComposition,
  type Canvas2DLike,
  type DrawOptions,
  type DrawableFrame,
  type TransitionDrawing,
} from "./compositor.js";
import {
  DecodeScheduler,
  DEFAULT_LOOKAHEAD_US,
  planFrames,
  type FrameDecoder,
} from "./decode-scheduler.js";
import { FrameStats, scaledCanvasSize, type FrameStatsSnapshot } from "./frame-stats.js";
import { PlaybackController, type MonotonicClock, type PlaybackState } from "./playback-clock.js";

/*
 * The Preview Engine. It owns playback timing, decode scheduling, and drawing for one
 * canvas. The editor gives it read-only Project snapshots; it never edits them.
 *
 * While playing, each animation frame reads Timeline time from the clock, composes that
 * time, asks the scheduler for frames from there through the lookahead window, and draws.
 * When a needed frame is not decoded yet, the Clip's previous frame stays on screen and
 * the presentation counts as dropped. While paused, the engine draws on demand and again
 * whenever a decoded frame arrives.
 */

export interface LivePlayback {
  /** Picture of a playing element for the layer, if one is ready. */
  liveFrame(layer: MediaLayer): DrawableFrame | undefined;
  /** Starts, corrects, and stops live elements for the presented composition. */
  syncPlayback(composition: PreviewComposition, playing: boolean): void;
  /**
   * Timeline time set by the leading media element while playing, or null. When it is
   * a number, Timeline time follows it, so playback waits for media that is loading.
   */
  leadTimeUs?(): number | null;
  dispose?(): void;
}

export interface PreviewSurface {
  width: number;
  height: number;
}

export interface PreviewEngineOptions {
  readonly surface: PreviewSurface;
  readonly context: Canvas2DLike;
  readonly clock: MonotonicClock;
  readonly decoder: FrameDecoder<DrawableFrame>;
  /** Media-element playback for the fallback path. */
  readonly live?: LivePlayback;
  readonly requestFrame: (callback: () => void) => unknown;
  readonly cancelFrame: (handle: unknown) => void;
  readonly quality?: PreviewQuality;
  readonly lookaheadUs?: number;
  readonly maxInFlight?: number;
  readonly statsWindow?: number;
  readonly pressureThreshold?: number;
  /** Timeline time and state after every presented frame. */
  readonly onTimeUpdate?: (timeUs: number, state: PlaybackState) => void;
  readonly onStats?: (stats: FrameStatsSnapshot) => void;
  readonly onDecodeError?: (assetId: string, error: unknown) => void;
  readonly unavailableLabel?: (layer: MediaLayer) => string;
  /** Draws Transitions with xfade shaders; without it they are dissolves. */
  readonly transitions?: TransitionDrawing;
  /** Applies colour correction; without it, it is not shown. */
  readonly colorFilter?: DrawOptions["colorFilter"];
  readonly keyFilter?: DrawOptions["keyFilter"];
  /** Called when the frame on screen starts or stops showing a Transition as a dissolve. */
  readonly onSimplified?: (simplified: boolean) => void;
}

export class PreviewEngine {
  readonly #options: PreviewEngineOptions;
  readonly #controller: PlaybackController;
  readonly #scheduler: DecodeScheduler<DrawableFrame>;
  readonly #stats: FrameStats;
  /** Last frame drawn for each Clip, shown again when the next one is late. */
  readonly #held = new Map<string, DrawableFrame>();
  #snapshot: ProjectSnapshotV1 | null = null;
  #quality: PreviewQuality;
  #frameHandle: unknown = null;
  #redrawQueued = false;
  #disposed = false;
  #simplified = false;
  #lastComposition: PreviewComposition | null = null;
  #hiddenZooms: ReadonlySet<string> = new Set();
  #unkeyed: ReadonlySet<string> = new Set();

  public constructor(options: PreviewEngineOptions) {
    this.#options = options;
    this.#controller = new PlaybackController(options.clock, 0);
    this.#quality = options.quality ?? "full";
    this.#stats = new FrameStats({
      ...(options.statsWindow === undefined ? {} : { windowSize: options.statsWindow }),
      ...(options.pressureThreshold === undefined ? {} : { threshold: options.pressureThreshold }),
    });
    this.#scheduler = new DecodeScheduler<DrawableFrame>({
      decoder: options.decoder,
      ...(options.maxInFlight === undefined ? {} : { maxInFlight: options.maxInFlight }),
      onError: (error, frame) => options.onDecodeError?.(frame.assetId, error),
      onFrameReady: () => {
        if (this.#controller.state !== "playing") this.#queueRedraw();
      },
    });
  }

  public get state(): PlaybackState {
    return this.#controller.state;
  }

  public get quality(): PreviewQuality {
    return this.#quality;
  }

  public currentTimeUs(): number {
    return this.#controller.currentTimeUs();
  }

  public get lastComposition(): PreviewComposition | null {
    return this.#lastComposition;
  }

  /** Shows a new Project revision. Playback continues from the same Timeline time. */
  public setSnapshot(snapshot: ProjectSnapshotV1): void {
    const previous = this.#snapshot;
    this.#snapshot = snapshot;
    const variant = snapshot.variants[snapshot.activeVariantId];
    this.#controller.setDuration(variant?.durationUs ?? 0);
    if (previous !== null) {
      for (const [assetId, asset] of Object.entries(previous.assets)) {
        const next = snapshot.assets[assetId];
        if (next === undefined || next.proxy?.status !== asset.proxy?.status) {
          this.#scheduler.invalidateAsset(assetId);
        }
      }
    }
    this.#queueRedraw();
  }

  /**
   * Clips drawn with their green screen off while paused, so the backdrop colour can be
   * picked from the Preview. Playing always keys them.
   */
  public setKeyOffWhilePaused(clipIds: readonly string[]): void {
    const next = new Set(clipIds);
    if (next.size === this.#unkeyed.size && [...next].every((id) => this.#unkeyed.has(id))) return;
    this.#unkeyed = next;
    this.#queueRedraw();
  }

  /**
   * Zoom clips not drawn while paused, so the whole frame shows while the Creator chooses
   * where a zoom goes. Playing always shows them.
   */
  public setZoomsHiddenWhilePaused(clipIds: readonly string[]): void {
    const next = new Set(clipIds);
    if (next.size === this.#hiddenZooms.size && [...next].every((id) => this.#hiddenZooms.has(id)))
      return;
    this.#hiddenZooms = next;
    this.#queueRedraw();
  }

  /** Redraws the current time, as after a `preview.invalidated` event. */
  public invalidate(): void {
    this.#queueRedraw();
  }

  /** Changes Preview resolution only. Render Job settings are not affected. */
  public setQuality(quality: PreviewQuality): void {
    if (quality === this.#quality) return;
    this.#quality = quality;
    this.#stats.resetWindow();
    this.#queueRedraw();
  }

  public play(fromUs?: number): void {
    if (this.#disposed || this.#snapshot === null) return;
    this.#controller.play(fromUs);
    this.#stats.resetWindow();
    this.#schedule();
  }

  public pause(): void {
    this.#controller.pause();
    this.#stopLoop();
    this.#present();
  }

  public seek(timeUs: number): void {
    this.#controller.seek(timeUs);
    this.#held.clear();
    this.#stats.resetWindow();
    if (this.#controller.state === "playing") this.#schedule();
    else this.#queueRedraw();
  }

  public dispose(): void {
    this.#disposed = true;
    this.#stopLoop();
    this.#scheduler.dispose();
    this.#options.live?.dispose?.();
    this.#held.clear();
  }

  #schedule(): void {
    if (this.#disposed || this.#frameHandle !== null) return;
    this.#frameHandle = this.#options.requestFrame(() => {
      this.#frameHandle = null;
      this.#redrawQueued = false;
      this.#present();
      if (this.#controller.state === "playing") this.#schedule();
    });
  }

  #queueRedraw(): void {
    if (this.#disposed || this.#redrawQueued) return;
    this.#redrawQueued = true;
    this.#schedule();
  }

  #stopLoop(): void {
    if (this.#frameHandle !== null) this.#options.cancelFrame(this.#frameHandle);
    this.#frameHandle = null;
    this.#redrawQueued = false;
  }

  /** Composes, schedules, and draws the current time. */
  #present(): void {
    const snapshot = this.#snapshot;
    if (this.#disposed || snapshot === null) return;
    if (this.#controller.state === "playing") {
      // The media leads: follow the playing element instead of running ahead of it.
      const lead = this.#options.live?.leadTimeUs?.();
      if (lead !== null && lead !== undefined && Number.isFinite(lead)) {
        this.#controller.seek(lead);
      }
    }
    const timeUs = this.#controller.currentTimeUs();
    const playing = this.#controller.state === "playing";
    const composed = composeAt(snapshot, timeUs);
    const composition =
      playing || (this.#hiddenZooms.size === 0 && this.#unkeyed.size === 0)
        ? composed
        : {
            ...composed,
            layers: composed.layers
              .filter((layer) => layer.kind !== "zoom" || !this.#hiddenZooms.has(layer.clipId))
              .map((layer) =>
                (layer.kind === "video" || layer.kind === "image") &&
                this.#unkeyed.has(layer.clipId)
                  ? { ...layer, chromaKey: null }
                  : layer,
              ),
          };
    this.#lastComposition = composition;

    const mediaAt = (at: number) => mediaLayersOf(composeAt(snapshot, at));
    const lookahead = playing ? (this.#options.lookaheadUs ?? DEFAULT_LOOKAHEAD_US) : 0;
    // Live elements supply the picture while playing, so only paused frames and images
    // need decoding then.
    const plan = planFrames(mediaAt, timeUs, lookahead, this.#scheduler.frameIntervalUs).filter(
      (frame) =>
        !playing ||
        this.#options.live === undefined ||
        snapshot.assets[frame.assetId]?.kind === "image",
    );
    this.#scheduler.update(plan);
    this.#options.live?.syncPlayback(composition, playing);

    const size = scaledCanvasSize(composition.canvas, this.#quality);
    if (this.#options.surface.width !== size.width) this.#options.surface.width = size.width;
    if (this.#options.surface.height !== size.height) this.#options.surface.height = size.height;

    let late = false;
    const visibleClips = new Set<string>();
    const drawn = drawComposition(this.#options.context, composition, {
      scale: QUALITY_SCALE[this.#quality],
      ...(this.#options.unavailableLabel === undefined
        ? {}
        : { unavailableLabel: this.#options.unavailableLabel }),
      ...(this.#options.colorFilter === undefined
        ? {}
        : { colorFilter: this.#options.colorFilter }),
      ...(this.#options.keyFilter === undefined ? {} : { keyFilter: this.#options.keyFilter }),
      ...(this.#options.transitions === undefined
        ? {}
        : { transitions: this.#options.transitions }),
      frameFor: (layer) => {
        visibleClips.add(layer.clipId);
        const fresh = this.#options.live?.liveFrame(layer) ?? this.#scheduler.frameFor(layer);
        if (fresh !== undefined) {
          this.#held.set(layer.clipId, fresh);
          return fresh;
        }
        late = true;
        return this.#held.get(layer.clipId);
      },
    });
    const simplified = drawn.simplifiedTransitions > 0;
    if (simplified !== this.#simplified) {
      this.#simplified = simplified;
      this.#options.onSimplified?.(simplified);
    }
    for (const clipId of this.#held.keys()) {
      if (!visibleClips.has(clipId)) this.#held.delete(clipId);
    }

    if (playing) {
      this.#stats.record(late);
      this.#options.onStats?.(this.#stats.snapshot(this.#quality));
    }
    // Report the time that was drawn, not a later clock reading.
    this.#options.onTimeUpdate?.(timeUs, this.#controller.state);
    if (this.#controller.state === "ended") this.#options.live?.syncPlayback(composition, false);
  }
}
