import type { ProjectSnapshotV1 } from "@opencut/contracts";
import { describe, expect, it } from "vitest";

import { composeAt } from "./composition.js";
import { lessonSnapshot } from "./test-support.js";

/** The lesson with its narration ("voice", 2 s from 2 s) changed. */
function withVoice(change: Record<string, unknown>): ProjectSnapshotV1 {
  const snapshot = structuredClone(lessonSnapshot());
  for (const track of Object.values(snapshot.variants).flatMap((variant) => variant.tracks)) {
    for (const clip of track.clips) if (clip.id === "voice") Object.assign(clip, change);
  }
  return snapshot;
}

const voiceGain = (snapshot: ProjectSnapshotV1, atUs: number) =>
  composeAt(snapshot, atUs).audio.find((voice) => voice.clipId === "voice")?.gain;

describe("clip sound in the Preview", () => {
  it("follows the clip's fades, at its volume", () => {
    const voice = lessonSnapshot()
      .variants[lessonSnapshot().activeVariantId]!.tracks.flatMap((track) => track.clips)
      .find((clip) => clip.id === "voice")!;
    const start = voice.timelineStartUs;
    const end = start + voice.timelineDurationUs;
    const faded = withVoice({ gain: 0.5, fadeInUs: 100_000, fadeOutUs: 100_000 });
    expect(voiceGain(faded, start)).toBe(0);
    expect(voiceGain(faded, start + 50_000)).toBeCloseTo(0.25);
    expect(voiceGain(faded, start + 120_000)).toBeCloseTo(0.5);
    expect(voiceGain(faded, end - 50_000)).toBeCloseTo(0.25);
  });

  it("keeps a clip playing at level 0 at the start of a fade, and drops a muted clip", () => {
    const voice = lessonSnapshot()
      .variants[lessonSnapshot().activeVariantId]!.tracks.flatMap((track) => track.clips)
      .find((clip) => clip.id === "voice")!;
    const faded = withVoice({ fadeInUs: 100_000 });
    // Still a voice, so its media element is not stopped and restarted.
    expect(voiceGain(faded, voice.timelineStartUs)).toBe(0);
    expect(voiceGain(withVoice({ muted: true }), voice.timelineStartUs + 50_000)).toBeUndefined();
  });
});

describe("ducking in the Preview", () => {
  it("lowers music tracks while other sound plays, and nothing else", () => {
    const snapshot = structuredClone(lessonSnapshot());
    const variant = snapshot.variants[snapshot.activeVariantId]!;
    const voice = variant.tracks
      .flatMap((track) => track.clips)
      .find((clip) => clip.id === "voice")!;
    const voiceTrack = variant.tracks.find((track) => track.clips.includes(voice))!;
    // The narration's track is the "music" here; the lecture's sound is the speech.
    variant.ducking = { musicTrackIds: [voiceTrack.id], level: 0.5, fadeUs: 0 };
    const at = voice.timelineStartUs + 50_000;
    const voices = composeAt(snapshot, at).audio;
    expect(voices.find((item) => item.clipId === "voice")?.gain).toBeCloseTo(0.5);
    expect(voices.find((item) => item.clipId === "base")?.gain).toBe(0.8);
  });
});
