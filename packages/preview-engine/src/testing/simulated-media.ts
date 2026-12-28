import type { VideoElementLike } from "../media-element-runtime.js";
import type { MonotonicClock } from "../playback-clock.js";

/*
 * A media element simulation for integration tests. Time advances with a shared clock:
 * while playing, `currentTime` grows by elapsed clock time × playbackRate × drift.
 * Loading and seeking take configurable clock time, during which no frame is ready, as
 * in browsers. Tests advance the clock and call `step()` to deliver due events.
 */

export interface SimulatedMediaOptions {
  /** Clock time from `load()` to `loadeddata`. */
  readonly loadLatencyUs?: number;
  /** Clock time from setting `currentTime` to `seeked`. */
  readonly seekLatencyUs?: number;
  /** Media runs this much faster than the clock (1.02 = 2 % fast), as decoders do. */
  readonly drift?: number;
  /** Media duration in seconds. */
  readonly durationSeconds?: number;
}

export class SimulatedClock implements MonotonicClock {
  public timeUs = 0;
  public nowUs(): number {
    return this.timeUs;
  }
}

/** Every simulated element in a test, so `step()` can drive them together. */
export class SimulatedMedia {
  public readonly elements: SimulatedVideoElement[] = [];
  public readonly clock: SimulatedClock;
  readonly #options: SimulatedMediaOptions;

  public constructor(clock: SimulatedClock, options: SimulatedMediaOptions = {}) {
    this.clock = clock;
    this.#options = options;
  }

  public create(): SimulatedVideoElement {
    const element = new SimulatedVideoElement(this.clock, this.#options);
    this.elements.push(element);
    return element;
  }

  /** Advances playing elements to the clock and fires due events. */
  public step(): void {
    for (const element of this.elements) element.step();
  }

  public playing(): SimulatedVideoElement[] {
    return this.elements.filter((element) => !element.paused && element.src !== "");
  }
}

export class SimulatedVideoElement implements VideoElementLike {
  public src = "";
  public muted = false;
  public volume = 1;
  public preload = "";
  public crossOrigin: string | null = null;
  public playsInline = false;
  public playbackRate = 1;
  public paused = true;
  public readyState = 0;
  public videoWidth = 1280;
  public videoHeight = 720;
  /** Seeks requested, including the initial positioning. */
  public seeks = 0;
  readonly #clock: SimulatedClock;
  readonly #options: Required<SimulatedMediaOptions>;
  readonly #listeners = new Map<string, Set<() => void>>();
  #mediaTimeUs = 0;
  #lastStepUs: number;
  #loadDoneAtUs: number | null = null;
  #seekDoneAtUs: number | null = null;

  public constructor(clock: SimulatedClock, options: SimulatedMediaOptions) {
    this.#clock = clock;
    this.#options = {
      loadLatencyUs: options.loadLatencyUs ?? 50_000,
      seekLatencyUs: options.seekLatencyUs ?? 30_000,
      drift: options.drift ?? 1,
      durationSeconds: options.durationSeconds ?? 600,
    };
    this.#lastStepUs = clock.timeUs;
  }

  public get seeking(): boolean {
    return this.#seekDoneAtUs !== null;
  }

  public get currentTime(): number {
    return this.#mediaTimeUs / 1_000_000;
  }

  public set currentTime(seconds: number) {
    this.#mediaTimeUs = Math.round(seconds * 1_000_000);
    this.seeks += 1;
    if (this.readyState >= 1) {
      this.readyState = 1;
      this.#seekDoneAtUs = this.#clock.timeUs + this.#options.seekLatencyUs;
    }
  }

  public play(): Promise<void> {
    this.paused = false;
    this.#lastStepUs = this.#clock.timeUs;
    return Promise.resolve();
  }

  public pause(): void {
    this.step();
    this.paused = true;
  }

  public removeAttribute(name: string): void {
    if (name === "src") this.src = "";
  }

  public load(): void {
    if (this.src === "") {
      this.readyState = 0;
      this.#loadDoneAtUs = null;
      this.#seekDoneAtUs = null;
      return;
    }
    this.readyState = 0;
    this.#loadDoneAtUs = this.#clock.timeUs + this.#options.loadLatencyUs;
  }

  public addEventListener(type: string, listener: () => void): void {
    let set = this.#listeners.get(type);
    if (set === undefined) {
      set = new Set();
      this.#listeners.set(type, set);
    }
    set.add(listener);
  }

  public removeEventListener(type: string, listener: () => void): void {
    this.#listeners.get(type)?.delete(listener);
  }

  /** The source time of the picture currently shown, in microseconds. */
  public get mediaTimeUs(): number {
    return this.#mediaTimeUs;
  }

  public step(): void {
    const now = this.#clock.timeUs;
    if (this.#loadDoneAtUs !== null && now >= this.#loadDoneAtUs) {
      this.#loadDoneAtUs = null;
      this.readyState = 4;
      this.#emit("loadeddata");
    }
    if (this.#seekDoneAtUs !== null && now >= this.#seekDoneAtUs) {
      this.#seekDoneAtUs = null;
      this.readyState = 4;
      this.#emit("seeked");
    }
    if (!this.paused && this.readyState >= 2 && this.#seekDoneAtUs === null) {
      const elapsed = now - this.#lastStepUs;
      this.#mediaTimeUs = Math.min(
        this.#options.durationSeconds * 1_000_000,
        this.#mediaTimeUs + Math.round(elapsed * this.playbackRate * this.#options.drift),
      );
    }
    this.#lastStepUs = now;
  }

  #emit(type: string): void {
    for (const listener of [...(this.#listeners.get(type) ?? [])]) listener();
  }
}
