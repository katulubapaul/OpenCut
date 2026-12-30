import { isClipAudible } from "./audio.js";
import type { ProjectSnapshotV1 } from "./project.js";
import type { DuckingV1, TimelineVariantV1 } from "./timeline.js";

/*
 * Ducking, shared by the Preview and export so both lower the music at the same times.
 * Speech is every audible Clip that is not on a music Track. While speech plays, music
 * is at `level`; it fades down over `fadeUs` before speech starts and back up over
 * `fadeUs` after it ends. Pauses shorter than one second (or than the two fades) do not
 * bring the music back up, so it does not pump between sentences, and the fades of two
 * ranges never overlap: the depth at any time comes from one range at most.
 */

export const DEFAULT_DUCKING_LEVEL = 0.25;
export const DEFAULT_DUCKING_FADE_US = 300_000;
/** Pauses in speech shorter than this keep the music down. */
export const DUCKING_HOLD_US = 1_000_000;

export interface SpeechRange {
  readonly startUs: number;
  readonly endUs: number;
}

/** Times something other than music can be heard, merged and in order. */
export function speechRanges(
  snapshot: Pick<ProjectSnapshotV1, "assets">,
  variant: Pick<TimelineVariantV1, "tracks">,
  ducking: Pick<DuckingV1, "musicTrackIds" | "fadeUs">,
): SpeechRange[] {
  const { musicTrackIds } = ducking;
  const holdUs = Math.max(DUCKING_HOLD_US, 2 * ducking.fadeUs);
  const music = new Set(musicTrackIds);
  const ranges: SpeechRange[] = [];
  for (const track of variant.tracks) {
    if (music.has(track.id) || (track.kind !== "audio" && track.kind !== "video")) continue;
    for (const clip of track.clips) {
      const asset = clip.assetId === null ? undefined : snapshot.assets[clip.assetId];
      if (asset === undefined || asset.kind === "image" || !isClipAudible(clip)) continue;
      if (!asset.probe.streams.some((stream) => stream.kind === "audio")) continue;
      ranges.push({
        startUs: clip.timelineStartUs,
        endUs: clip.timelineStartUs + clip.timelineDurationUs,
      });
    }
  }
  ranges.sort((left, right) => left.startUs - right.startUs);
  const merged: { startUs: number; endUs: number }[] = [];
  for (const range of ranges) {
    const last = merged.at(-1);
    if (last !== undefined && range.startUs - last.endUs < holdUs) {
      last.endUs = Math.max(last.endUs, range.endUs);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

/** How far down the music is at `atUs`: 0 at its own volume, 1 fully lowered. */
export function duckDepthAt(ranges: readonly SpeechRange[], fadeUs: number, atUs: number): number {
  let depth = 0;
  for (const range of ranges) {
    if (range.startUs - fadeUs > atUs) break;
    if (atUs >= range.startUs && atUs <= range.endUs) return 1;
    const before = fadeUs === 0 ? 0 : (atUs - (range.startUs - fadeUs)) / fadeUs;
    const after = fadeUs === 0 ? 0 : (range.endUs + fadeUs - atUs) / fadeUs;
    depth = Math.max(depth, Math.min(1, Math.max(0, atUs < range.startUs ? before : after)));
  }
  return depth;
}

/** The music's level multiplier at `atUs`: 1, down to `ducking.level` under speech. */
export function duckingGainAt(
  ducking: DuckingV1,
  ranges: readonly SpeechRange[],
  atUs: number,
): number {
  return 1 - (1 - ducking.level) * duckDepthAt(ranges, ducking.fadeUs, atUs);
}
