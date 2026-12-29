import type { ClipV1, SourceAssetV1, TrackV1 } from "@opencut/contracts";

/*
 * Cuts and the limits of a Transition's length.
 *
 * A Transition between Clips A and B is centred on their Cut: A keeps playing for half
 * the duration past its out point and B starts half the duration before its in point.
 * Those frames come from the Clips' Handles (source media beyond their in and out
 * points), so the Timeline does not change. A Transition at a Clip's start or end (from
 * or to black) uses the Clip's own frames and needs no Handles.
 *
 * Each half is also limited to half of each Clip's length, so a Transition at a Clip's
 * start and one at its end never overlap.
 */

export interface Cut {
  readonly trackId: string;
  readonly fromClipId: string;
  readonly toClipId: string;
  /** Timeline time of the Cut. */
  readonly atUs: number;
}

/** Cuts on a Track: Clips that touch, in Timeline order. Gaps are not Cuts. */
export function cutsOf(track: Pick<TrackV1, "id" | "clips">): Cut[] {
  const clips = [...track.clips].sort((a, b) => a.timelineStartUs - b.timelineStartUs);
  const cuts: Cut[] = [];
  for (let index = 1; index < clips.length; index += 1) {
    const from = clips[index - 1];
    const to = clips[index];
    if (from === undefined || to === undefined) continue;
    const end = from.timelineStartUs + from.timelineDurationUs;
    if (end === to.timelineStartUs) {
      cuts.push({ trackId: track.id, fromClipId: from.id, toClipId: to.id, atUs: end });
    }
  }
  return cuts;
}

/** Source time per Timeline time for a Clip (2 when it plays twice as fast). */
function speedOf(clip: ClipV1): number {
  return clip.sourceDurationUs / clip.timelineDurationUs;
}

/** True for Clips whose picture does not change with time: stills and generated content. */
function isTimeless(clip: ClipV1, asset: SourceAssetV1 | undefined): boolean {
  return clip.assetId === null || asset?.kind === "image";
}

/** Timeline time of source media available after the Clip's out point. */
export function tailHandleUs(clip: ClipV1, asset: SourceAssetV1 | undefined): number {
  if (isTimeless(clip, asset)) return Number.POSITIVE_INFINITY;
  if (asset === undefined) return 0;
  const spare = asset.probe.durationUs - (clip.sourceStartUs + clip.sourceDurationUs);
  return Math.max(0, Math.floor(spare / speedOf(clip)));
}

/** Timeline time of source media available before the Clip's in point. */
export function headHandleUs(clip: ClipV1, asset: SourceAssetV1 | undefined): number {
  if (isTimeless(clip, asset)) return Number.POSITIVE_INFINITY;
  return Math.max(0, Math.floor(clip.sourceStartUs / speedOf(clip)));
}

/**
 * The longest Transition a Cut allows: twice the smaller Handle, and no longer than
 * either Clip, so each half stays within half of each Clip.
 */
export function maxCutTransitionUs(
  from: ClipV1,
  to: ClipV1,
  assets: Readonly<Record<string, SourceAssetV1>>,
): number {
  const fromAsset = from.assetId === null ? undefined : assets[from.assetId];
  const toAsset = to.assetId === null ? undefined : assets[to.assetId];
  const handles = 2 * Math.min(tailHandleUs(from, fromAsset), headHandleUs(to, toAsset));
  const lengths = Math.min(from.timelineDurationUs, to.timelineDurationUs);
  return evenFloor(Math.min(handles, lengths));
}

/** The longest fade from or to black at a Clip's start or end: half the Clip. */
export function maxEdgeTransitionUs(clip: ClipV1): number {
  return evenFloor(clip.timelineDurationUs / 2);
}

/** Rounds down to an even number of microseconds, so the duration halves exactly. */
function evenFloor(value: number): number {
  if (!Number.isFinite(value)) return Number.MAX_SAFE_INTEGER - 1;
  const floored = Math.floor(value);
  return floored - (floored % 2);
}

export interface DurationLimit {
  readonly durationUs: number;
  /** True when the requested duration was shortened to fit. */
  readonly limited: boolean;
  readonly maxUs: number;
}

/** Fits a requested duration within a maximum. */
export function fitDuration(requestedUs: number, maxUs: number): DurationLimit {
  const even = evenFloor(Math.max(0, requestedUs));
  return even <= maxUs
    ? { durationUs: even, limited: false, maxUs }
    : { durationUs: maxUs, limited: true, maxUs };
}
