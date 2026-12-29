import type { ProjectSnapshotV1, TrackV1, TransitionV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";

import type { Canvas2DLike } from "./compositor.js";
import type { MonotonicClock } from "./playback-clock.js";

/* Test helpers. Not exported from the package. */

export class ManualClock implements MonotonicClock {
  public timeUs = 1_000_000_000;
  public nowUs(): number {
    return this.timeUs;
  }
  public advance(us: number): void {
    this.timeUs += us;
  }
}

export interface DrawCall {
  readonly op: string;
  readonly args: readonly unknown[];
}

/** Records drawing calls; text is 10 units wide per character. */
export function recordingContext(): Canvas2DLike & { calls: DrawCall[] } {
  const calls: DrawCall[] = [];
  const record =
    (op: string) =>
    (...args: unknown[]) => {
      calls.push({ op, args });
    };
  return {
    calls,
    fillStyle: "",
    font: "",
    textAlign: "",
    textBaseline: "",
    save: record("save"),
    restore: record("restore"),
    setTransform: record("setTransform"),
    translate: record("translate"),
    rotate: record("rotate"),
    fillRect: record("fillRect"),
    drawImage: record("drawImage"),
    fillText: record("fillText"),
    measureText: (text: string) => ({ width: text.length * 10 }),
  };
}

/**
 * Lesson fixture (16:9):
 * - Track "video-a" (order 0): clip "base" 0-4 s of a 10 s video with audio (source from 1 s).
 * - Track "graphic-b" (order 1): clip "logo" 1-3 s of an image.
 * - Track "caption-c" (order 2): caption "Fractions" 0.5-2 s, chapter marker 0-4 s.
 * - Track "audio-d" (order 3): clip "voice" 2-2.25 s of an audio file.
 */
export function lessonSnapshot(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("preview-engine");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    probe: {
      format: "mov,mp4",
      durationUs: 10_000_000,
      sizeBytes: 10,
      streams: [
        {
          index: 0,
          kind: "video",
          codec: "h264",
          durationUs: 10_000_000,
          width: 1280,
          height: 720,
          frameRate: 30,
          sampleRate: null,
          channels: null,
        },
        {
          index: 1,
          kind: "audio",
          codec: "aac",
          durationUs: 10_000_000,
          width: null,
          height: null,
          frameRate: null,
          sampleRate: 48_000,
          channels: 2,
        },
      ],
    },
  });
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "logo-image" });
  builder.withAsset(MEDIA_FIXTURES.spokenAudio, { id: "voice-audio" });
  builder.withTrack("video", { id: "video-a", order: 0 });
  builder.withTrack("graphic", { id: "graphic-b", order: 1 });
  builder.withTrack("caption", { id: "caption-c", order: 2 });
  builder.withTrack("audio", { id: "audio-d", order: 3 });
  builder.withClip("video-a", "lecture", {
    id: "base",
    timelineStartUs: 0,
    timelineDurationUs: 4_000_000,
    sourceStartUs: 1_000_000,
    sourceDurationUs: 4_000_000,
    gain: 0.8,
  });
  builder.withClip("graphic-b", "logo-image", {
    id: "logo",
    timelineStartUs: 1_000_000,
    timelineDurationUs: 2_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 2_000_000,
    gain: null,
  });
  const style = {
    fontFamily: "sans-serif",
    fontSizePx: 40,
    color: "#fff",
    backgroundColor: "#000",
    align: "center" as const,
  };
  builder.withClip("caption-c", null, {
    id: "cap",
    timelineStartUs: 500_000,
    timelineDurationUs: 1_500_000,
    sourceStartUs: 0,
    sourceDurationUs: 1_500_000,
    gain: null,
    generatedContent: { type: "caption", text: "Fractions", style },
  });
  builder.withClip("caption-c", null, {
    id: "chapter",
    timelineStartUs: 0,
    timelineDurationUs: 4_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 4_000_000,
    gain: null,
    generatedContent: { type: "chapter_marker", title: "Intro" },
  });
  builder.withClip("audio-d", "voice-audio", {
    id: "voice",
    timelineStartUs: 2_000_000,
    timelineDurationUs: 250_000,
    sourceStartUs: 0,
    sourceDurationUs: 250_000,
    gain: 1,
  });
  return builder.build();
}

/*
 * Lesson fixture with the base video cut in two at 2 s:
 * - "first" plays 0-2 s from source 1-3 s, "second" 2-4 s from source 3-5 s.
 * Both have media beyond their ends (Handles), which Transitions use.
 */
export function cutSnapshot(
  transitions: readonly TransitionV1[],
  edit?: (tracks: TrackV1[]) => TrackV1[],
): ProjectSnapshotV1 {
  const snapshot = lessonSnapshot();
  const variant = snapshot.variants[snapshot.activeVariantId];
  if (variant === undefined) throw new Error("No variant");
  let tracks = variant.tracks.map((track): TrackV1 => {
    if (track.id !== "video-a") return track;
    const base = track.clips[0];
    if (base === undefined) throw new Error("No clip");
    return {
      ...track,
      clips: [
        { ...base, id: "first", timelineDurationUs: 2_000_000, sourceDurationUs: 2_000_000 },
        {
          ...base,
          id: "second",
          timelineStartUs: 2_000_000,
          timelineDurationUs: 2_000_000,
          sourceStartUs: 3_000_000,
          sourceDurationUs: 2_000_000,
        },
      ],
      transitions: [...transitions],
    };
  });
  if (edit !== undefined) tracks = edit(tracks);
  snapshot.variants[snapshot.activeVariantId] = { ...variant, tracks };
  return snapshot;
}
