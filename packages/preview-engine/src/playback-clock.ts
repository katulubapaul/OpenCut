/*
 * Playback timing. A monotonic clock, normally the Web Audio clock, is the authority:
 * Timeline time during playback is derived from it, and video frames and Captions are
 * chosen for that time. Media elements that play sound are corrected toward it.
 */

export interface MonotonicClock {
  /** Monotonic time in microseconds. Only differences are meaningful. */
  nowUs(): number;
}

/** The Web Audio clock. `currentTime` advances with the audio hardware. */
export function audioContextClock(context: { readonly currentTime: number }): MonotonicClock {
  return { nowUs: () => Math.round(context.currentTime * 1_000_000) };
}

/** A fallback clock when Web Audio is unavailable. */
export function performanceClock(performanceLike: { now(): number }): MonotonicClock {
  return { nowUs: () => Math.round(performanceLike.now() * 1_000) };
}

export type PlaybackState = "paused" | "playing" | "ended";

/** Timeline time as a function of the clock, with play, pause, seek, and end handling. */
export class PlaybackController {
  readonly #clock: MonotonicClock;
  #durationUs: number;
  #state: PlaybackState = "paused";
  /** Timeline time when playback (re)started, and clock time at that moment. */
  #anchorTimelineUs = 0;
  #anchorClockUs = 0;

  public constructor(clock: MonotonicClock, durationUs = 0) {
    this.#clock = clock;
    this.#durationUs = Math.max(0, durationUs);
  }

  public get state(): PlaybackState {
    this.currentTimeUs();
    return this.#state;
  }

  public get durationUs(): number {
    return this.#durationUs;
  }

  /** Updates the duration after an edit; playback past the new end stops there. */
  public setDuration(durationUs: number): void {
    const now = this.currentTimeUs();
    this.#durationUs = Math.max(0, durationUs);
    if (now > this.#durationUs)
      this.#freeze(this.#durationUs, this.#state === "paused" ? "paused" : "ended");
  }

  /** Starts playback from `fromUs` (defaults to the current time). */
  public play(fromUs: number = this.currentTimeUs()): void {
    let start = clampTime(fromUs, this.#durationUs);
    // Playing at the end restarts from the beginning, as media players do.
    if (start >= this.#durationUs) start = 0;
    if (this.#durationUs === 0) {
      this.#freeze(0, "ended");
      return;
    }
    this.#anchorTimelineUs = start;
    this.#anchorClockUs = this.#clock.nowUs();
    this.#state = "playing";
  }

  public pause(): void {
    this.#freeze(this.currentTimeUs(), "paused");
  }

  public seek(timeUs: number): void {
    const target = clampTime(timeUs, this.#durationUs);
    if (this.#state === "playing") {
      this.#anchorTimelineUs = target;
      this.#anchorClockUs = this.#clock.nowUs();
    } else {
      this.#freeze(target, "paused");
    }
  }

  /** The Timeline time now. Reaching the end switches the state to `ended`. */
  public currentTimeUs(): number {
    if (this.#state !== "playing") return this.#anchorTimelineUs;
    const elapsed = Math.max(0, this.#clock.nowUs() - this.#anchorClockUs);
    const time = this.#anchorTimelineUs + elapsed;
    if (time >= this.#durationUs) {
      this.#freeze(this.#durationUs, "ended");
      return this.#durationUs;
    }
    return time;
  }

  #freeze(timeUs: number, state: PlaybackState): void {
    this.#anchorTimelineUs = timeUs;
    this.#anchorClockUs = this.#clock.nowUs();
    this.#state = state;
  }
}

function clampTime(timeUs: number, durationUs: number): number {
  if (!Number.isFinite(timeUs)) return 0;
  return Math.min(Math.max(0, Math.round(timeUs)), durationUs);
}

/** Audio and video may differ by at most this much before a media element is corrected. */
export const AV_SYNC_TOLERANCE_US = 40_000;
/** Beyond this drift a media element is seeked instead of sped up or slowed down. */
export const HARD_RESYNC_US = 300_000;
/** Largest playback-rate change used to pull a media element back into sync. */
export const MAX_RATE_ADJUSTMENT = 0.1;

export type SyncAction =
  | { readonly kind: "none"; readonly playbackRate: 1 }
  | { readonly kind: "rate"; readonly playbackRate: number }
  | { readonly kind: "seek"; readonly sourceTimeUs: number; readonly playbackRate: 1 };

/** Once correcting, an element is pulled this close before returning to normal speed. */
export const SYNC_TARGET_US = 10_000;
/** Drift is removed over about this much time, within MAX_RATE_ADJUSTMENT. */
const CORRECTION_WINDOW_US = 500_000;

/**
 * How to bring a playing media element back to the clock. Small drift is removed by
 * running the element slightly faster or slower, which is inaudible and keeps it
 * playing; seeking stalls an element, so it is used only for large drift.
 *
 * Correction starts when drift exceeds AV_SYNC_TOLERANCE_US and, while the element is
 * running at a corrected rate (`currentRate` ≠ 1), continues until drift is within
 * SYNC_TARGET_US. Without this hysteresis an element would settle right at the
 * tolerance instead of near zero.
 */
export function syncAction(
  expectedSourceUs: number,
  actualSourceUs: number,
  currentRate = 1,
): SyncAction {
  const driftUs = actualSourceUs - expectedSourceUs;
  const magnitude = Math.abs(driftUs);
  if (magnitude > HARD_RESYNC_US) {
    return { kind: "seek", sourceTimeUs: expectedSourceUs, playbackRate: 1 };
  }
  const correcting = currentRate !== 1;
  if (magnitude > AV_SYNC_TOLERANCE_US || (correcting && magnitude > SYNC_TARGET_US)) {
    const adjustment = Math.min(MAX_RATE_ADJUSTMENT, magnitude / CORRECTION_WINDOW_US);
    const rate = driftUs > 0 ? 1 - adjustment : 1 + adjustment;
    return { kind: "rate", playbackRate: Math.round(rate * 1_000) / 1_000 };
  }
  return { kind: "none", playbackRate: 1 };
}
