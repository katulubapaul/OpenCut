import { describe, expect, it } from "vitest";

import { composeAt } from "./composition.js";
import { drawComposition, placeLayer, wrapText, type DrawableFrame } from "./compositor.js";
import type { FrameDecoder } from "./decode-scheduler.js";
import type { FrameStatsSnapshot } from "./frame-stats.js";
import { MediaElementRuntime, type VideoElementLike } from "./media-element-runtime.js";
import { PreviewEngine } from "./preview-engine.js";
import { cutSnapshot, lessonSnapshot, ManualClock, recordingContext } from "./test-support.js";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("placeLayer", () => {
  it("contains the source in the canvas", () => {
    expect(placeLayer(1280, 720, { width: 1920, height: 1080 }, null)).toMatchObject({
      width: 1920,
      height: 1080,
      centerX: 960,
      centerY: 540,
    });
    // A horizontal source on a vertical canvas is letterboxed.
    expect(placeLayer(1920, 1080, { width: 1080, height: 1920 }, null)).toMatchObject({
      width: 1080,
      height: 607.5,
    });
  });

  it("applies crop, scale, offset, and rotation", () => {
    const placement = placeLayer(
      1000,
      1000,
      { width: 1080, height: 1920 },
      {
        x: 0.25,
        y: -0.1,
        scale: 0.5,
        rotationDeg: 90,
        cropTop: 0,
        cropRight: 0.5,
        cropBottom: 0,
        cropLeft: 0,
      },
    );
    expect(placement).toMatchObject({
      sx: 0,
      sw: 500,
      sh: 1000,
      width: 480,
      height: 960,
      centerX: 810,
      centerY: 768,
    });
    expect(placement?.rotationRad).toBeCloseTo(Math.PI / 2);
    expect(
      placeLayer(
        10,
        10,
        { width: 10, height: 10 },
        {
          x: 0,
          y: 0,
          scale: 1,
          rotationDeg: 0,
          cropTop: 0.5,
          cropRight: 0,
          cropBottom: 0.5,
          cropLeft: 0,
        },
      ),
    ).toBeNull();
  });

  it("wraps text by measured width", () => {
    expect(wrapText(recordingContext(), "one two three four", 100)).toEqual([
      "one two",
      "three four",
    ]);
  });
});

describe("drawComposition", () => {
  it("draws media in layer order, captions on top, and placeholders for missing media", () => {
    const snapshot = lessonSnapshot();
    const lecture = snapshot.assets["lecture"];
    if (lecture === undefined) throw new Error("No asset");
    snapshot.assets["lecture"] = { ...lecture, availability: "missing" };
    const context = recordingContext();
    const logo: DrawableFrame = { image: "logo-bitmap", width: 160, height: 90 };
    const result = drawComposition(context, composeAt(snapshot, 1_500_000), {
      scale: 0.5,
      frameFor: (layer) => (layer.assetId === "logo-image" ? logo : undefined),
      unavailableLabel: () => "lecture.mp4 is missing",
    });
    expect(result).toEqual({ missingFrames: 0, placeholders: 1, simplifiedTransitions: 0 });
    expect(context.calls[0]).toEqual({ op: "setTransform", args: [0.5, 0, 0, 0.5, 0, 0] });
    const drawn = context.calls
      .filter((call) => call.op === "fillText" || call.op === "drawImage")
      .map((call) => (call.op === "fillText" ? call.args[0] : call.args[0]));
    expect(drawn).toEqual(["lecture.mp4 is missing", "logo-bitmap", "Fractions"]);
  });
});

/** Engine harness with a manual clock and animation-frame queue. */
function engineHarness(decoder: FrameDecoder<DrawableFrame>) {
  const clock = new ManualClock();
  const frames: (() => void)[] = [];
  const context = recordingContext();
  const surface = { width: 0, height: 0 };
  const times: number[] = [];
  const stats: FrameStatsSnapshot[] = [];
  const engine = new PreviewEngine({
    surface,
    context,
    clock,
    decoder,
    requestFrame: (callback) => frames.push(callback),
    cancelFrame: () => {
      frames.length = 0;
    },
    statsWindow: 3,
    pressureThreshold: 0.5,
    onTimeUpdate: (timeUs) => times.push(timeUs),
    onStats: (snapshot) => stats.push(snapshot),
  });
  const tick = (advanceUs = 0) => {
    clock.advance(advanceUs);
    const next = frames.shift();
    next?.();
  };
  return { engine, clock, frames, context, surface, times, stats, tick };
}

const instantDecoder: FrameDecoder<DrawableFrame> = {
  decode: (assetId, sourceTimeUs) =>
    Promise.resolve({ image: `${assetId}@${String(sourceTimeUs)}`, width: 1280, height: 720 }),
};

describe("PreviewEngine", () => {
  it("plays from the playhead on the clock and draws the composition at each time", async () => {
    const harness = engineHarness(instantDecoder);
    harness.engine.setSnapshot(lessonSnapshot());
    harness.engine.play(1_000_000);
    harness.tick(0);
    await flush();
    harness.tick(33_333);
    harness.tick(33_333);
    expect(harness.times).toEqual([1_000_000, 1_033_333, 1_066_666]);
    const images = harness.context.calls
      .filter((call) => call.op === "drawImage")
      .map((call) => call.args[0]);
    expect(images.at(-2)).toBe("lecture@2066646");
    expect(harness.surface).toEqual({ width: 1920, height: 1080 });
  });

  it("counts late frames as dropped and suggests lower quality without touching the snapshot", () => {
    const never: FrameDecoder<DrawableFrame> = { decode: () => new Promise(() => undefined) };
    const harness = engineHarness(never);
    const snapshot = lessonSnapshot();
    const frozen = structuredClone(snapshot);
    harness.engine.setSnapshot(snapshot);
    harness.engine.play(0);
    harness.tick(0);
    harness.tick(33_333);
    harness.tick(33_333);
    expect(harness.stats.at(-1)).toMatchObject({
      dropped: 3,
      pressure: 1,
      suggestedQuality: "half",
    });

    harness.engine.setQuality("half");
    harness.tick(33_333);
    expect(harness.surface).toEqual({ width: 960, height: 540 });
    expect(snapshot).toEqual(frozen);
  });

  it("redraws a paused preview when the frame arrives", async () => {
    let finish: (frame: DrawableFrame) => void = () => undefined;
    const harness = engineHarness({
      decode: () => new Promise<DrawableFrame>((resolve) => (finish = resolve)),
    });
    harness.engine.setSnapshot(lessonSnapshot());
    harness.engine.seek(500_000);
    harness.tick();
    expect(harness.context.calls.some((call) => call.op === "drawImage")).toBe(false);
    finish({ image: "late", width: 1280, height: 720 });
    await flush();
    expect(harness.frames).toHaveLength(1);
    harness.tick();
    expect(
      harness.context.calls.filter((call) => call.op === "drawImage").map((call) => call.args[0]),
    ).toEqual(["late"]);
  });

  it("reports the time of the frame it drew, even if the clock moved while drawing", () => {
    const harness = engineHarness(instantDecoder);
    const reported: number[] = [];
    const engine = new PreviewEngine({
      surface: harness.surface,
      context: {
        ...harness.context,
        // Drawing takes 5 ms of clock time.
        setTransform: () => harness.clock.advance(5_000),
      },
      clock: harness.clock,
      decoder: instantDecoder,
      requestFrame: (callback) => harness.frames.push(callback),
      cancelFrame: () => undefined,
      onTimeUpdate: (timeUs) => reported.push(timeUs),
    });
    engine.setSnapshot(lessonSnapshot());
    engine.play(495_000);
    harness.tick(0);
    expect(reported).toEqual([495_000]);
    expect(engine.lastComposition?.timeUs).toBe(495_000);
  });

  it("stops at the end of the timeline", () => {
    const harness = engineHarness(instantDecoder);
    harness.engine.setSnapshot(lessonSnapshot());
    harness.engine.play(3_990_000);
    harness.tick(0);
    harness.tick(50_000);
    expect(harness.engine.state).toBe("ended");
    expect(harness.frames).toEqual([]);
    expect(harness.times.at(-1)).toBe(4_000_000);
  });
});

class FakeVideo implements VideoElementLike {
  public src = "";
  public muted = false;
  public volume = 1;
  public preload = "";
  public crossOrigin: string | null = null;
  public playsInline = false;
  public currentTime = 0;
  public playbackRate = 1;
  public seeking = false;
  public paused = true;
  public readyState = 0;
  public videoWidth = 1280;
  public videoHeight = 720;
  public plays = 0;
  readonly #listeners = new Map<string, (() => void)[]>();
  public play() {
    this.paused = false;
    this.plays += 1;
    return Promise.resolve();
  }
  public pause() {
    this.paused = true;
  }
  public removeAttribute() {
    this.src = "";
  }
  public load() {
    if (this.src !== "") {
      queueMicrotask(() => {
        this.readyState = 4;
        this.emit("loadeddata");
      });
    }
  }
  public addEventListener(type: string, listener: () => void) {
    this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
  }
  public removeEventListener(type: string, listener: () => void) {
    this.#listeners.set(
      type,
      (this.#listeners.get(type) ?? []).filter((item) => item !== listener),
    );
  }
  public emit(type: string) {
    const listeners = this.#listeners.get(type) ?? [];
    this.#listeners.set(type, []);
    for (const listener of listeners) listener();
  }
}

describe("MediaElementRuntime", () => {
  it("plays both Clips of a Transition, each at its own source time", async () => {
    const elements: FakeVideo[] = [];
    const runtime = new MediaElementRuntime({
      createElement: () => {
        const element = new FakeVideo();
        elements.push(element);
        return element;
      },
      resolveMediaUrl: (assetId) => Promise.resolve(`/media/${assetId}`),
      capture: (element) => Promise.resolve({ image: element, width: 1, height: 1 }),
    });
    const snapshot = cutSnapshot([
      {
        id: "t1",
        kind: "dissolve",
        fromClipId: "first",
        toClipId: "second",
        durationUs: 1_000_000,
        easing: "linear",
        audioCrossfade: true,
      },
    ]);
    runtime.syncPlayback(composeAt(snapshot, 1_750_000), true);
    await flush();
    const lecture = elements.filter((element) => element.src === "/media/lecture");
    expect(lecture).toHaveLength(2);
    // The incoming Clip starts in its Handle, 0.25 s before its source start of 3 s.
    expect(lecture.map((element) => element.currentTime)).toEqual([2.75, 2.75]);
    expect(lecture.map((element) => element.volume)).toEqual([0.8 * 0.75, 0.8 * 0.25]);
    // After the Transition only the incoming Clip plays.
    runtime.syncPlayback(composeAt(snapshot, 2_600_000), true);
    expect(lecture.map((element) => element.paused)).toEqual([true, false]);
    runtime.dispose();
  });

  it("plays clip elements with their sound and corrects drift beyond the tolerance", async () => {
    const elements: FakeVideo[] = [];
    const runtime = new MediaElementRuntime({
      createElement: () => {
        const element = new FakeVideo();
        elements.push(element);
        return element;
      },
      resolveMediaUrl: (assetId) => Promise.resolve(`/media/${assetId}`),
      capture: (element) => Promise.resolve({ image: element, width: 1, height: 1 }),
    });
    const snapshot = lessonSnapshot();
    runtime.syncPlayback(composeAt(snapshot, 2_100_000), true);
    await flush();
    expect(elements.map((element) => element.src)).toEqual([
      "/media/lecture",
      "/media/voice-audio",
    ]);
    const [video, voice] = elements;
    if (video === undefined || voice === undefined) throw new Error("Elements missing");
    expect([video.muted, video.volume, video.currentTime]).toEqual([false, 0.8, 3.1]);

    // The video is audible, so it leads: Timeline time follows it and it is never
    // corrected toward the clock.
    expect(runtime.leadTimeUs()).toBe(2_100_000);
    video.currentTime = 3.13;
    runtime.syncPlayback(composeAt(snapshot, 2_100_000), true);
    expect([video.currentTime, video.playbackRate, video.plays]).toEqual([3.13, 1, 1]);
    expect(runtime.leadTimeUs()).toBe(2_130_000);
    // While the lead waits for data or seeks, Timeline time holds.
    video.readyState = 2;
    expect(runtime.leadTimeUs()).toBe(2_130_000);
    video.seeking = true;
    expect(runtime.leadTimeUs()).toBe(2_100_000);
    video.seeking = false;
    video.readyState = 4;

    // The other element (the voice) follows Timeline time. Small drift is removed by
    // rate, without seeking.
    const v0 = voice.currentTime;
    voice.currentTime = v0 + 0.1;
    runtime.syncPlayback(composeAt(snapshot, 2_100_000), true);
    expect([voice.currentTime, voice.playbackRate]).toEqual([v0 + 0.1, 0.9]);
    // Correction continues below the 40 ms tolerance until within 10 ms.
    voice.currentTime = v0 + 0.03;
    runtime.syncPlayback(composeAt(snapshot, 2_100_000), true);
    expect(voice.playbackRate).toBe(0.94);
    voice.currentTime = v0 + 0.005;
    runtime.syncPlayback(composeAt(snapshot, 2_100_000), true);
    expect(voice.playbackRate).toBe(1);
    // Drift is not corrected while the element is seeking.
    voice.currentTime = v0 + 0.8;
    voice.seeking = true;
    runtime.syncPlayback(composeAt(snapshot, 2_100_000), true);
    expect(voice.currentTime).toBe(v0 + 0.8);
    voice.seeking = false;
    runtime.syncPlayback(composeAt(snapshot, 2_100_000), true);
    expect([voice.currentTime, voice.playbackRate]).toEqual([v0, 1]);
    expect(runtime.liveFrame({ clipId: "base" } as never)).toMatchObject({
      width: 1280,
      height: 720,
    });

    // After the voice clip ends, its element stops.
    runtime.syncPlayback(composeAt(snapshot, 2_500_000), true);
    expect([voice.paused, voice.src]).toEqual([true, ""]);
    runtime.syncPlayback(composeAt(snapshot, 2_500_000), false);
    expect([video.paused, video.src]).toEqual([true, ""]);
  });

  it("seeks a muted element to decode paused frames", async () => {
    const element = new FakeVideo();
    const runtime = new MediaElementRuntime({
      createElement: () => element,
      resolveMediaUrl: () => Promise.resolve("/media/lecture"),
      capture: (video) =>
        Promise.resolve({ image: `frame@${String(video.currentTime)}`, width: 1, height: 1 }),
    });
    const pending = runtime.decode("lecture", 2_500_000, new AbortController().signal);
    await flush();
    expect(element.muted).toBe(true);
    element.emit("seeked");
    await expect(pending).resolves.toMatchObject({ image: "frame@2.5" });
  });

  it("leaves out a zoom being placed while paused, and always shows it while playing", () => {
    const harness = engineHarness(instantDecoder);
    const snapshot = lessonSnapshot();
    const variant = snapshot.variants[snapshot.activeVariantId]!;
    const withZoom = {
      ...snapshot,
      variants: {
        ...snapshot.variants,
        [variant.id]: {
          ...variant,
          tracks: [
            ...variant.tracks,
            {
              id: "zooms",
              kind: "graphic" as const,
              order: 9,
              rippleEnabled: false,
              clips: [
                {
                  id: "closer",
                  assetId: null,
                  timelineStartUs: 0,
                  timelineDurationUs: 2_000_000,
                  sourceStartUs: 0,
                  sourceDurationUs: 2_000_000,
                  transform: null,
                  gain: null,
                  generatedContent: {
                    type: "zoom" as const,
                    center: { x: 0.5, y: 0.5 },
                    scale: 2,
                    rampUs: 0,
                  },
                },
              ],
            },
          ],
        },
      },
    };
    harness.engine.setSnapshot(withZoom);
    harness.engine.seek(1_000_000);
    harness.tick(0);
    const kinds = () => harness.engine.lastComposition?.layers.map((layer) => layer.kind) ?? [];
    expect(kinds()).toContain("zoom");
    harness.engine.setZoomsHiddenWhilePaused(["closer"]);
    harness.tick(0);
    expect(kinds()).not.toContain("zoom");
    harness.engine.play(1_000_000);
    harness.tick(0);
    expect(kinds()).toContain("zoom");
  });
});
