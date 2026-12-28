import { QUALITY_SCALE, type PreviewQuality } from "./composition.js";

/*
 * Dropped-frame accounting. A presented frame is "dropped" when at least one visible,
 * available media layer had no decoded frame in time and the previous frame was shown
 * instead. Pressure is the dropped share of the most recent presentations; when it
 * stays above the threshold, the engine suggests the next lower Preview quality. The
 * suggestion never changes Render Job settings.
 */

export interface FrameStatsSnapshot {
  readonly presented: number;
  readonly dropped: number;
  /** Dropped share of the recent window, 0 to 1. */
  readonly pressure: number;
  /** A lower quality worth offering, or null. */
  readonly suggestedQuality: PreviewQuality | null;
}

export interface FrameStatsOptions {
  /** Presentations in the pressure window. Defaults to 60 (2 s at 30 fps). */
  readonly windowSize?: number;
  /** Pressure above which a lower quality is suggested. Defaults to 0.2. */
  readonly threshold?: number;
}

const QUALITY_ORDER: readonly PreviewQuality[] = ["full", "half", "quarter"];

export function lowerQuality(quality: PreviewQuality): PreviewQuality | null {
  const index = QUALITY_ORDER.indexOf(quality);
  return QUALITY_ORDER[index + 1] ?? null;
}

export class FrameStats {
  readonly #windowSize: number;
  readonly #threshold: number;
  readonly #window: boolean[] = [];
  #windowDropped = 0;
  #presented = 0;
  #dropped = 0;

  public constructor(options: FrameStatsOptions = {}) {
    this.#windowSize = Math.max(1, options.windowSize ?? 60);
    this.#threshold = options.threshold ?? 0.2;
  }

  public record(dropped: boolean): void {
    this.#presented += 1;
    if (dropped) this.#dropped += 1;
    this.#window.push(dropped);
    if (dropped) this.#windowDropped += 1;
    if (this.#window.length > this.#windowSize && this.#window.shift() === true) {
      this.#windowDropped -= 1;
    }
  }

  /** Clears the window, for example after a seek or a quality change. */
  public resetWindow(): void {
    this.#window.length = 0;
    this.#windowDropped = 0;
  }

  public snapshot(quality: PreviewQuality): FrameStatsSnapshot {
    const pressure = this.#window.length === 0 ? 0 : this.#windowDropped / this.#window.length;
    const full = this.#window.length >= this.#windowSize;
    return {
      presented: this.#presented,
      dropped: this.#dropped,
      pressure,
      suggestedQuality: full && pressure > this.#threshold ? lowerQuality(quality) : null,
    };
  }
}

/** Backing-store size of the Preview canvas at a quality. */
export function scaledCanvasSize(
  canvas: { readonly width: number; readonly height: number },
  quality: PreviewQuality,
): { width: number; height: number } {
  const scale = QUALITY_SCALE[quality];
  return {
    width: Math.max(1, Math.round(canvas.width * scale)),
    height: Math.max(1, Math.round(canvas.height * scale)),
  };
}
