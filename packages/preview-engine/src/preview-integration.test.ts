/*
 * Preview integration tests (Requirements 2.3, 2.6, 7.1 to 7.4). The real PreviewEngine,
 * compositor, decode scheduler, and media-element runtime run together against
 * simulated media elements that load, seek, drift, and play on a shared clock. Each test
 * presents frames at 60 Hz and checks what was drawn and heard against the Timeline.
 */
import type { ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { describe, expect, it } from "vitest";

import type { Canvas2DLike } from "./compositor.js";
import type { FrameStatsSnapshot } from "./frame-stats.js";
import { MediaElementRuntime } from "./media-element-runtime.js";
import { AV_SYNC_TOLERANCE_US } from "./playback-clock.js";
import { PreviewEngine } from "./preview-engine.js";
import {
  SimulatedClock,
  SimulatedMedia,
  SimulatedVideoElement,
  type SimulatedMediaOptions,
} from "./testing/simulated-media.js";

const FRAME_US = 16_667;

/** Two frames at 30 fps: the "Caption timing tolerance" for this MVP. */
const CAPTION_TOLERANCE_US = 66_667;

const CAPTION_STYLE = {
  fontFamily: "sans-serif",
  fontSizePx: 40,
  color: "#fff",
  backgroundColor: null,
  align: "center" as const,
};

/**
 * - "lecture" (10 s video with sound) on video-a (order 0): 0-6 s from source 1 s.
 * - "broll" (video, no audio stream) on video-b (order 1): 1-3 s from source 4 s.
 * - "logo" image on graphic-c (order 2): 0-6 s.
 * - Captions on caption-d (order 3): "One" 1-2 s, "Two" 2-3.5 s.
 * - "voice" audio on audio-e (order 4): 2-4 s from source 0.
 */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("preview-integration").named("Lesson");
  const stream = (kind: "video" | "audio") => ({
    index: kind === "video" ? 0 : 1,
    kind,
    codec: kind === "video" ? "vp9" : "opus",
    durationUs: 10_000_000,
    width: kind === "video" ? 1280 : null,
    height: kind === "video" ? 720 : null,
    frameRate: kind === "video" ? 30 : null,
    sampleRate: kind === "audio" ? 48_000 : null,
    channels: kind === "audio" ? 2 : null,
  });
  const probe = (kinds: ("video" | "audio")[]) => ({
    format: "webm",
    durationUs: 10_000_000,
    sizeBytes: 1,
    streams: kinds.map(stream),
  });
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    probe: probe(["video", "audio"]),
  });
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "broll",
    kind: "video",
    probe: probe(["video"]),
  });
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "logo" });
  builder.withAsset(MEDIA_FIXTURES.spokenAudio, { id: "voice", probe: probe(["audio"]) });
  builder.withTrack("video", { id: "video-a", order: 0 });
  builder.withTrack("video", { id: "video-b", order: 1 });
  builder.withTrack("graphic", { id: "graphic-c", order: 2 });
  builder.withTrack("caption", { id: "caption-d", order: 3 });
  builder.withTrack("audio", { id: "audio-e", order: 4 });
  builder.withClip("video-a", "lecture", {
    id: "base",
    timelineStartUs: 0,
    timelineDurationUs: 6_000_000,
    sourceStartUs: 1_000_000,
    sourceDurationUs: 6_000_000,
    gain: 1,
  });
  builder.withClip("video-b", "broll", {
    id: "cutaway",
    timelineStartUs: 1_000_000,
    timelineDurationUs: 2_000_000,
    sourceStartUs: 4_000_000,
    sourceDurationUs: 2_000_000,
    gain: 1,
  });
  builder.withClip("graphic-c", "logo", {
    id: "badge",
    timelineStartUs: 0,
    timelineDurationUs: 6_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 5_000_000,
  });
  for (const [id, text, start, end] of [
    ["cap-1", "One", 1_000_000, 2_000_000],
    ["cap-2", "Two", 2_000_000, 3_500_000],
  ] as const) {
    builder.withClip("caption-d", null, {
      id,
      timelineStartUs: start,
      timelineDurationUs: end - start,
      sourceStartUs: 0,
      sourceDurationUs: end - start,
      generatedContent: { type: "caption", text, style: CAPTION_STYLE },
    });
  }
  builder.withClip("audio-e", "voice", {
    id: "narration",
    timelineStartUs: 2_000_000,
    timelineDurationUs: 2_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 2_000_000,
    gain: 0.5,
  });
  return builder.build();
}

interface Presented {
  /** Engine time of the presented frame; set after drawing. */
  timeUs: number;
  /** Media drawn bottom to top, with the source time each showed. */
  readonly media: { readonly assetId: string; readonly sourceUs: number }[];
  readonly text: string[];
  readonly scale: number;
}

function assetOf(src: string): string {
  return src.split("/").at(-1) ?? "";
}

function harness(options: SimulatedMediaOptions & { readonly missing?: readonly string[] } = {}) {
  const clock = new SimulatedClock();
  const media = new SimulatedMedia(clock, options);
  const requestedUrls: string[] = [];
  const presented: Presented[] = [];
  const stats: FrameStatsSnapshot[] = [];
  let current: Presented | null = null;
  const missing = new Set(options.missing ?? []);

  const context: Canvas2DLike = {
    fillStyle: "",
    font: "",
    textAlign: "",
    textBaseline: "",
    save: () => undefined,
    restore: () => undefined,
    setTransform: (a) => {
      // drawComposition starts every presentation with setTransform.
      current = { timeUs: Number.NaN, media: [], text: [], scale: a };
      presented.push(current);
    },
    translate: () => undefined,
    rotate: () => undefined,
    fillRect: () => undefined,
    drawImage: (image) => {
      const frame = image as SimulatedVideoElement | { assetId: string; sourceUs: number };
      current?.media.push(
        frame instanceof SimulatedVideoElement
          ? { assetId: assetOf(frame.src), sourceUs: frame.mediaTimeUs }
          : frame,
      );
    },
    fillText: (text) => current?.text.push(text),
    measureText: (text) => ({ width: text.length * 20 }),
  };

  const runtime = new MediaElementRuntime({
    createElement: () => media.create(),
    resolveMediaUrl: (assetId) => {
      if (missing.has(assetId)) return Promise.resolve(null);
      requestedUrls.push(assetId);
      return Promise.resolve(`/api/media/${assetId}`);
    },
    // A paused-frame decode copies the element's current picture.
    capture: (element) =>
      Promise.resolve({
        image: {
          assetId: assetOf(element.src),
          sourceUs: Math.round(element.currentTime * 1_000_000),
        },
        width: 1280,
        height: 720,
      }),
  });

  const frames: (() => void)[] = [];
  const surface = { width: 0, height: 0 };
  const engine = new PreviewEngine({
    surface,
    context,
    clock,
    decoder: runtime,
    live: runtime,
    requestFrame: (callback) => frames.push(callback),
    cancelFrame: () => {
      frames.length = 0;
    },
    statsWindow: 30,
    onTimeUpdate: (timeUs) => {
      if (current !== null && Number.isNaN(current.timeUs)) current.timeUs = timeUs;
    },
    onStats: (snapshot) => stats.push(snapshot),
  });

  const settle = async () => {
    for (let index = 0; index < 5; index += 1) await Promise.resolve();
  };

  /** Advances one display frame: media events, decodes, then the animation frame. */
  async function frame(): Promise<void> {
    clock.timeUs += FRAME_US;
    media.step();
    await settle();
    media.step();
    frames.shift()?.();
    await settle();
  }

  async function run(durationUs: number): Promise<void> {
    const until = clock.timeUs + durationUs;
    while (clock.timeUs < until) await frame();
  }

  return { engine, clock, media, presented, stats, surface, requestedUrls, frame, run };
}

/** Expected source time for a clip at a Timeline time. */
const SOURCE_OFFSETS: Readonly<Record<string, number>> = {
  lecture: 1_000_000, // source 1 s at Timeline 0
  broll: 3_000_000, // source 4 s at Timeline 1 s
  voice: -2_000_000, // source 0 at Timeline 2 s
};

describe("Preview playback integration", () => {
  it("starts playback at the selected playhead with picture and sound from there", async () => {
    const h = harness();
    h.engine.setSnapshot(lesson());
    h.engine.seek(2_500_000);
    // The paused Preview shows the frame at the playhead before Play is pressed.
    await h.run(150_000);
    const paused = h.presented.at(-1);
    expect(paused?.timeUs).toBe(2_500_000);
    expect(paused?.media.find((item) => item.assetId === "lecture")?.sourceUs).toBe(3_499_965);
    h.engine.play();
    await h.run(400_000);

    // Playback starts at the playhead: the first playing presentation is at the next
    // display frame, and keeps the paused picture while the playing element loads.
    const first = h.presented.find((frame) => frame.timeUs > 2_500_000);
    expect((first?.timeUs ?? 0) - 2_500_000).toBeLessThanOrEqual(FRAME_US);
    expect(first?.media.find((item) => item.assetId === "lecture")?.sourceUs).toBe(3_499_965);
    // Sound: the lecture element and the narration element start at their source times.
    const [lectureElement, narrationElement] = ["lecture", "voice"].map((id) =>
      h.media.elements.find((element) => !element.muted && assetOf(element.src) === id),
    );
    expect(lectureElement).toBeDefined();
    expect(narrationElement?.volume).toBe(0.5);
    const now = h.engine.currentTimeUs();
    for (const [element, assetId] of [
      [lectureElement, "lecture"],
      [narrationElement, "voice"],
    ] as const) {
      expect(
        Math.abs((element?.mediaTimeUs ?? 0) - (now + (SOURCE_OFFSETS[assetId] ?? 0))),
      ).toBeLessThanOrEqual(AV_SYNC_TOLERANCE_US);
    }
    // The b-roll has no audio stream, so its element is muted.
    expect(
      h.media.elements
        .filter((element) => assetOf(element.src) === "broll")
        .every((element) => element.muted),
    ).toBe(true);
  });

  it("composites tracks in timeline order and follows a reorder", async () => {
    const h = harness();
    const snapshot = lesson();
    h.engine.setSnapshot(snapshot);
    h.engine.seek(1_500_000);
    for (let index = 0; index < 10; index += 1) await h.frame();
    const settled = h.presented.at(-1);
    expect(settled?.media.map((item) => item.assetId)).toEqual(["lecture", "broll", "logo"]);
    expect(settled?.text).toEqual(["One"]);

    // Move the b-roll track to the top.
    const variant = snapshot.variants[snapshot.activeVariantId];
    if (variant === undefined) throw new Error("No variant");
    h.engine.setSnapshot({
      ...snapshot,
      variants: {
        ...snapshot.variants,
        [variant.id]: {
          ...variant,
          tracks: variant.tracks.map((track) =>
            track.id === "video-b" ? { ...track, order: 9 } : track,
          ),
        },
      },
    });
    for (let index = 0; index < 10; index += 1) await h.frame();
    expect(h.presented.at(-1)?.media.map((item) => item.assetId)).toEqual([
      "lecture",
      "logo",
      "broll",
    ]);
  });

  it("keeps sound, picture, and captions together on drifting media", async () => {
    // Decoders run 3 % fast: without correction they would be 120 ms off after 4 s.
    const h = harness({ drift: 1.03 });
    h.engine.setSnapshot(lesson());
    h.engine.play(0);
    await h.run(5_500_000);

    const playing = h.presented.filter((frame) => frame.timeUs > 0 && frame.timeUs < 5_400_000);
    const lateStart = 300_000;
    let worstVideoUs = 0;
    for (const frame of playing) {
      if (frame.timeUs < lateStart) continue;
      for (const item of frame.media) {
        if (item.assetId === "logo") continue;
        const expected = frame.timeUs + (SOURCE_OFFSETS[item.assetId] ?? 0);
        // The cutaway's element starts when its clip starts; allow its first frames to load.
        const clipStart = item.assetId === "broll" ? 1_000_000 : 0;
        if (frame.timeUs < clipStart + lateStart) continue;
        worstVideoUs = Math.max(worstVideoUs, Math.abs(item.sourceUs - expected));
      }
    }
    // Picture follows the clock within the A/V tolerance plus one display frame.
    expect(worstVideoUs).toBeLessThanOrEqual(AV_SYNC_TOLERANCE_US + FRAME_US);

    // Captions are drawn exactly while the engine time is inside their interval.
    for (const frame of playing) {
      const expected =
        frame.timeUs >= 1_000_000 && frame.timeUs < 2_000_000
          ? ["One"]
          : frame.timeUs >= 2_000_000 && frame.timeUs < 3_500_000
            ? ["Two"]
            : [];
      expect([frame.timeUs, frame.text]).toEqual([frame.timeUs, expected]);
    }
    // And each caption appears within the caption tolerance of its start.
    const firstTwo = playing.find((frame) => frame.text.includes("Two"));
    expect((firstTwo?.timeUs ?? Infinity) - 2_000_000).toBeLessThanOrEqual(CAPTION_TOLERANCE_US);
    // Correction used playback rate rather than repeated seeking.
    const lecture = h.media.elements.find(
      (element) => !element.muted && assetOf(element.src) === "lecture",
    );
    expect(lecture?.seeks).toBeLessThanOrEqual(2);
  });

  it("keeps the sound element in sync while it plays", async () => {
    const h = harness({ drift: 0.97 });
    h.engine.setSnapshot(lesson());
    h.engine.play(2_000_000);
    let worst = 0;
    for (let elapsed = 0; elapsed < 1_800_000; elapsed += FRAME_US) {
      await h.frame();
      const voice = h.media.elements.find(
        (element) => assetOf(element.src) === "voice" && !element.paused,
      );
      if (voice === undefined || elapsed < 300_000 || voice.seeking) continue;
      const expected = h.engine.currentTimeUs() + (SOURCE_OFFSETS["voice"] ?? 0);
      worst = Math.max(worst, Math.abs(voice.mediaTimeUs - expected));
    }
    // The sound leads, so Timeline time follows it even when its playback runs slow,
    // and the two never drift apart.
    expect(worst).toBeLessThanOrEqual(AV_SYNC_TOLERANCE_US + FRAME_US);
    expect(h.engine.currentTimeUs()).toBeGreaterThan(3_000_000);
  });

  it("shows an edit on the next frame while playing and when paused", async () => {
    const h = harness();
    const snapshot = lesson();
    h.engine.setSnapshot(snapshot);
    h.engine.play(1_200_000);
    await h.run(300_000);
    expect(h.presented.at(-1)?.text).toEqual(["One"]);

    const variant = snapshot.variants[snapshot.activeVariantId];
    if (variant === undefined) throw new Error("No variant");
    const edited: ProjectSnapshotV1 = {
      ...snapshot,
      variants: {
        ...snapshot.variants,
        [variant.id]: {
          ...variant,
          tracks: variant.tracks.map((track) =>
            track.id === "caption-d"
              ? {
                  ...track,
                  clips: track.clips.map((clip) =>
                    clip.id === "cap-1"
                      ? {
                          ...clip,
                          generatedContent: {
                            type: "caption" as const,
                            text: "Uno",
                            style: CAPTION_STYLE,
                          },
                        }
                      : clip,
                  ),
                }
              : track.id === "video-b"
                ? { ...track, clips: [] }
                : track,
          ),
        },
      },
    };
    h.engine.setSnapshot(edited);
    await h.frame();
    expect(h.presented.at(-1)?.text).toEqual(["Uno"]);
    expect(h.presented.at(-1)?.media.map((item) => item.assetId)).not.toContain("broll");
    // The removed clip's element stops.
    expect(
      h.media.elements.filter((element) => assetOf(element.src) === "broll" && !element.paused),
    ).toEqual([]);

    h.engine.pause();
    const count = h.presented.length;
    h.engine.setSnapshot(snapshot);
    await h.frame();
    expect(h.presented.length).toBe(count + 1);
    expect(h.presented.at(-1)?.text).toEqual(["One"]);
  });

  it("reports dropped frames while media is not ready and recovers", async () => {
    // Slow loading: 400 ms before any picture.
    const h = harness({ loadLatencyUs: 400_000, seekLatencyUs: 100_000 });
    h.engine.setSnapshot(lesson());
    h.engine.play(0);
    await h.run(1_000_000);
    const afterStartup = h.stats.at(-1);
    // About 24 presentations fall inside the 400 ms load; each lacks the lecture picture.
    const withoutLecture = h.presented.filter(
      (frame) => frame.timeUs < 400_000 && !frame.media.some((item) => item.assetId === "lecture"),
    ).length;
    expect(withoutLecture).toBeGreaterThan(20);
    expect(afterStartup?.dropped).toBeGreaterThanOrEqual(withoutLecture - 1);
    expect(afterStartup?.dropped).toBeLessThanOrEqual(afterStartup?.presented ?? 0);

    // The b-roll clip starts at 1 s and also takes 400 ms to load. Timeline time waited
    // for the first load, so the b-roll load ends later on the wall clock.
    await h.run(1_000_000);
    const droppedBefore = h.stats.at(-1)?.dropped ?? 0;
    await h.run(500_000);
    // Once everything is loaded, frames stop dropping.
    expect((h.stats.at(-1)?.dropped ?? 0) - droppedBefore).toBe(0);
    expect(h.stats.at(-1)?.suggestedQuality).toBeNull();
  });

  it("suggests a lower quality under sustained drops and changes only Preview resolution", async () => {
    const h = harness({ loadLatencyUs: 5_000_000 });
    const snapshot = lesson();
    const before = structuredClone(snapshot);
    h.engine.setSnapshot(snapshot);
    h.engine.play(0);
    await h.run(800_000);
    expect(h.stats.at(-1)?.suggestedQuality).toBe("half");
    expect(h.surface).toEqual({ width: 1920, height: 1080 });

    h.engine.setQuality("half");
    await h.frame();
    expect(h.surface).toEqual({ width: 960, height: 540 });
    // Layout is the same: the context is scaled, not the composition.
    expect(h.presented.at(-1)?.scale).toBe(0.5);
    // The pressure window restarts at the new quality, so the offer clears.
    expect(h.stats.at(-1)?.suggestedQuality).toBeNull();
    expect(snapshot).toEqual(before);
    expect(snapshot.settings.previewQuality).toBe("full");
  });

  it("plays the rest of the project when an asset is missing", async () => {
    const snapshot = lesson();
    const broll = snapshot.assets["broll"];
    if (broll === undefined) throw new Error("No asset");
    snapshot.assets["broll"] = { ...broll, availability: "missing" };
    const h = harness();
    h.engine.setSnapshot(snapshot);
    h.engine.play(1_000_000);
    await h.run(800_000);

    const last = h.presented.at(-1);
    // The missing clip is drawn as a placeholder (text), the others as pictures.
    expect(last?.media.map((item) => item.assetId)).toEqual(["lecture", "logo"]);
    expect(last?.text).toEqual(["Media unavailable", "One"]);
    expect(h.requestedUrls).not.toContain("broll");
    expect(h.media.elements.some((element) => assetOf(element.src) === "broll")).toBe(false);
    expect(h.engine.state).toBe("playing");
    // Missing media is not counted as dropped frames.
    const recent = h.stats.at(-1);
    expect(recent?.pressure ?? 1).toBeLessThan(0.2);
  });
});
