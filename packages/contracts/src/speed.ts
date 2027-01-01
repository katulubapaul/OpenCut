import type { ClipV1 } from "./timeline.js";

/*
 * Clip speed: how much source time plays per second of Timeline time. 2 plays twice as
 * fast (the Clip is half as long), 0.5 at half speed. The Preview and export keep the
 * sound's pitch at every speed.
 */

/** Slowest speed a Clip can play at: 25%. */
export const MIN_CLIP_SPEED = 0.25;
/** Fastest speed a Clip can play at: 400%. */
export const MAX_CLIP_SPEED = 4;

/** The Clip's speed from its source and Timeline lengths. */
export function clipSpeed(clip: Pick<ClipV1, "sourceDurationUs" | "timelineDurationUs">): number {
  return clip.sourceDurationUs / clip.timelineDurationUs;
}

/** The Timeline length of a source range played at `speed`. */
export function timelineDurationAtSpeed(sourceDurationUs: number, speed: number): number {
  return Math.max(1, Math.round(sourceDurationUs / speed));
}

/**
 * Whether a Clip that plays `sourceDurationUs` of its file in `timelineDurationUs` is
 * within the speeds OpenCut plays, allowing for the microsecond rounding of edits that
 * split a Clip into sped-up pieces.
 */
export function isClipSpeedAllowed(sourceDurationUs: number, timelineDurationUs: number): boolean {
  const speed = sourceDurationUs / timelineDurationUs;
  return speed >= MIN_CLIP_SPEED * (1 - 1e-4) && speed <= MAX_CLIP_SPEED * (1 + 1e-4);
}

/** Most pauses one "speed up pauses" edit changes. */
export const MAX_SPEED_UP_RANGES = 500;
