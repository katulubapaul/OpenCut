import type { ClipV1, TrackV1, TimelineVariantV1 } from "@opencut/contracts";

export function compareCanonicalIds(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function compareClips(left: ClipV1, right: ClipV1): number {
  return left.timelineStartUs - right.timelineStartUs || compareCanonicalIds(left.id, right.id);
}

export function compareTracks(left: TrackV1, right: TrackV1): number {
  return left.order - right.order || compareCanonicalIds(left.id, right.id);
}

export function canonicalizeTrack(track: TrackV1): TrackV1 {
  return { ...track, clips: [...track.clips].sort(compareClips) };
}

/** Returns a canonical copy without mutating Track or Clip input arrays. */
export function canonicalizeTracks(tracks: readonly TrackV1[]): TrackV1[] {
  return tracks.map(canonicalizeTrack).sort(compareTracks);
}

export function canonicalizeVariant(variant: TimelineVariantV1): TimelineVariantV1 {
  return { ...variant, tracks: canonicalizeTracks(variant.tracks) };
}
