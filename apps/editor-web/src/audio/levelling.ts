import { MAX_CLIP_GAIN, type LoudnessV1 } from "@opencut/contracts";

/*
 * Loudness levelling: the volume that brings a Clip to a common loudness, so a quiet
 * recording and a loud one sound alike. -16 LUFS is the usual level for speech online;
 * YouTube and podcast apps turn louder videos down to about there anyway. The volume is
 * kept low enough that the loudest peak stays at least 1 dB below clipping, and at most
 * 400%.
 */

export const LEVELLING_TARGET_LUFS = -16;
export const LEVELLING_PEAK_CEILING_DB = -1;

export interface Levelling {
  /** The volume to set, rounded to whole percent. */
  readonly gain: number;
  /** What limited it: the target loudness, peaks, or the 400% maximum. */
  readonly limitedBy: "target" | "peaks" | "maximum";
}

const fromDb = (db: number) => 10 ** (db / 20);
export const toDb = (gain: number) => 20 * Math.log10(gain);

/** The volume that levels a Clip, or null when it is silent. */
export function levellingGain(loudness: LoudnessV1): Levelling | null {
  if (loudness.integratedLufs === null) return null;
  const target = fromDb(LEVELLING_TARGET_LUFS - loudness.integratedLufs);
  const peaks =
    loudness.truePeakDb === null
      ? Number.POSITIVE_INFINITY
      : fromDb(LEVELLING_PEAK_CEILING_DB - loudness.truePeakDb);
  const gain = Math.min(target, peaks, MAX_CLIP_GAIN);
  const limitedBy = gain === target ? "target" : gain === peaks ? "peaks" : "maximum";
  return { gain: Math.max(0.01, Math.round(gain * 100) / 100), limitedBy };
}
