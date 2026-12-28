import { describe, expect, it } from "vitest";

import { chooseDecodePath, detectPreviewCapabilities } from "./capabilities.js";
import { FrameStats, lowerQuality, scaledCanvasSize } from "./frame-stats.js";
import {
  audioContextClock,
  PlaybackController,
  performanceClock,
  syncAction,
} from "./playback-clock.js";
import { ManualClock } from "./test-support.js";

describe("PlaybackController", () => {
  it("plays from the selected playhead position and follows the clock", () => {
    const clock = new ManualClock();
    const controller = new PlaybackController(clock, 5_000_000);
    controller.play(1_200_000);
    expect(controller.currentTimeUs()).toBe(1_200_000);
    clock.advance(500_000);
    expect(controller.currentTimeUs()).toBe(1_700_000);
    expect(controller.state).toBe("playing");
  });

  it("holds time while paused and resumes from there", () => {
    const clock = new ManualClock();
    const controller = new PlaybackController(clock, 5_000_000);
    controller.play(0);
    clock.advance(1_000_000);
    controller.pause();
    clock.advance(3_000_000);
    expect(controller.currentTimeUs()).toBe(1_000_000);
    controller.play();
    clock.advance(250_000);
    expect(controller.currentTimeUs()).toBe(1_250_000);
  });

  it("seeks while playing and while paused", () => {
    const clock = new ManualClock();
    const controller = new PlaybackController(clock, 5_000_000);
    controller.seek(2_000_000);
    expect([controller.currentTimeUs(), controller.state]).toEqual([2_000_000, "paused"]);
    controller.play();
    clock.advance(100_000);
    controller.seek(4_000_000);
    clock.advance(100_000);
    expect(controller.currentTimeUs()).toBe(4_100_000);
    controller.seek(-5);
    expect(controller.currentTimeUs()).toBe(0);
  });

  it("stops at the end and restarts from zero when played again", () => {
    const clock = new ManualClock();
    const controller = new PlaybackController(clock, 1_000_000);
    controller.play(900_000);
    clock.advance(500_000);
    expect([controller.currentTimeUs(), controller.state]).toEqual([1_000_000, "ended"]);
    controller.play();
    expect([controller.currentTimeUs(), controller.state]).toEqual([0, "playing"]);
  });

  it("ends early when an edit shortens the timeline under the playhead", () => {
    const clock = new ManualClock();
    const controller = new PlaybackController(clock, 5_000_000);
    controller.play(3_000_000);
    controller.setDuration(2_000_000);
    expect([controller.currentTimeUs(), controller.state]).toEqual([2_000_000, "ended"]);
    const empty = new PlaybackController(clock, 0);
    empty.play();
    expect(empty.state).toBe("ended");
  });

  it("reads Web Audio and performance clocks in microseconds", () => {
    expect(audioContextClock({ currentTime: 1.5 }).nowUs()).toBe(1_500_000);
    expect(performanceClock({ now: () => 12.25 }).nowUs()).toBe(12_250);
  });

  it("corrects media elements only beyond the sync tolerance", () => {
    expect(syncAction(2_000_000, 2_030_000)).toEqual({ kind: "none", playbackRate: 1 });
    // Ahead by 45 ms: slow down by 9 %.
    expect(syncAction(2_000_000, 2_045_000)).toEqual({ kind: "rate", playbackRate: 0.91 });
    // Behind by 200 ms: speed up, capped at 10 %.
    expect(syncAction(2_000_000, 1_800_000)).toEqual({ kind: "rate", playbackRate: 1.1 });
    // While correcting, keep going until within 10 ms, then return to normal speed.
    expect(syncAction(2_000_000, 2_030_000, 0.91)).toEqual({ kind: "rate", playbackRate: 0.94 });
    expect(syncAction(2_000_000, 2_008_000, 0.94)).toEqual({ kind: "none", playbackRate: 1 });
    expect(syncAction(2_000_000, 2_400_000)).toEqual({
      kind: "seek",
      sourceTimeUs: 2_000_000,
      playbackRate: 1,
    });
  });
});

describe("capabilities", () => {
  const fn = () => undefined;
  it("uses WebCodecs only with workers and OffscreenCanvas", () => {
    const all = detectPreviewCapabilities({
      VideoDecoder: fn,
      EncodedVideoChunk: fn,
      VideoFrame: fn,
      Worker: fn,
      OffscreenCanvas: fn,
      AudioContext: fn,
      HTMLVideoElement: fn,
    });
    expect(chooseDecodePath(all)).toBe("webcodecs");
    expect(chooseDecodePath(all, { preferWebCodecs: false })).toBe("media-element");
    expect(chooseDecodePath({ ...all, offscreenCanvas: false })).toBe("media-element");
    expect(chooseDecodePath(detectPreviewCapabilities({}))).toBeNull();
  });
});

describe("FrameStats", () => {
  it("suggests a lower quality when drops stay above the threshold", () => {
    const stats = new FrameStats({ windowSize: 10, threshold: 0.2 });
    for (let index = 0; index < 9; index += 1) stats.record(index % 3 === 0);
    // The window is not full yet.
    expect(stats.snapshot("full").suggestedQuality).toBeNull();
    stats.record(false);
    expect(stats.snapshot("full")).toEqual({
      presented: 10,
      dropped: 3,
      pressure: 0.3,
      suggestedQuality: "half",
    });
    expect(stats.snapshot("quarter").suggestedQuality).toBeNull();
    for (let index = 0; index < 10; index += 1) stats.record(false);
    expect(stats.snapshot("full")).toMatchObject({
      pressure: 0,
      dropped: 3,
      suggestedQuality: null,
    });
    stats.resetWindow();
    expect(stats.snapshot("full").pressure).toBe(0);
  });

  it("orders qualities and scales the canvas backing store only", () => {
    expect([lowerQuality("full"), lowerQuality("half"), lowerQuality("quarter")]).toEqual([
      "half",
      "quarter",
      null,
    ]);
    expect(scaledCanvasSize({ width: 1080, height: 1920 }, "quarter")).toEqual({
      width: 270,
      height: 480,
    });
  });
});
