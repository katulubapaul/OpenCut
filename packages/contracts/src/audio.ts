import type { ClipV1 } from "./timeline.js";

/*
 * A Clip's sound level over time, shared by the Preview and export so both play the same
 * volume, mute, and fades. Fades are linear, like the crossfades of Transitions.
 */

/** Loudest a Clip's volume can be set: 400%, about 12 dB above its source level. */
export const MAX_CLIP_GAIN = 4;

type AudioFields = Pick<ClipV1, "gain" | "muted" | "fadeInUs" | "fadeOutUs" | "timelineDurationUs">;

/** True when the Clip can be heard at all: it has a volume above zero and is not muted. */
export function isClipAudible(clip: Pick<ClipV1, "gain" | "muted">): boolean {
  return clip.gain !== null && clip.gain > 0 && clip.muted !== true;
}

/** The fade multiplier, 0 to 1, at `offsetUs` from the Clip's start. */
export function clipFadeAt(clip: AudioFields, offsetUs: number): number {
  let level = 1;
  const fadeIn = clip.fadeInUs ?? 0;
  const fadeOut = clip.fadeOutUs ?? 0;
  if (fadeIn > 0 && offsetUs < fadeIn) level = Math.max(0, offsetUs) / fadeIn;
  const untilEnd = clip.timelineDurationUs - offsetUs;
  if (fadeOut > 0 && untilEnd < fadeOut) level = Math.min(level, Math.max(0, untilEnd) / fadeOut);
  return level;
}

/** The Clip's level at `offsetUs` from its start: volume times fades; 0 when muted. */
export function clipAudioLevelAt(clip: AudioFields, offsetUs: number): number {
  if (!isClipAudible(clip)) return 0;
  return (clip.gain ?? 0) * clipFadeAt(clip, offsetUs);
}
