import type { ClipV1, ProjectSnapshotV1, TimeRange, TimelineVariantV1 } from "@opencut/contracts";

import { pruneClipFades } from "./audio-commands.js";

/*
 * A part of a version, as a version of its own starting at 0: for exporting one chapter
 * of a lecture as a short. Every Track is cut to the range (with ripple or not, since
 * titles and captions belong to the part): Clips that run across an edge are trimmed,
 * keeping the source they show there; the rest outside are left out; everything moves
 * earlier by the range's start. Transitions whose Clips were cut at an edge or left out
 * go, and so do Markers outside the range. The Project itself is not changed.
 */

const endOf = (clip: Pick<ClipV1, "timelineStartUs" | "timelineDurationUs">) =>
  clip.timelineStartUs + clip.timelineDurationUs;

/** Source offset of Timeline offset `offsetUs` in a Clip, as split_clip uses. */
function sourceOffsetAt(clip: ClipV1, offsetUs: number): number {
  if (offsetUs <= 0) return 0;
  if (offsetUs >= clip.timelineDurationUs) return clip.sourceDurationUs;
  return Math.floor((clip.sourceDurationUs * offsetUs) / clip.timelineDurationUs);
}

function cropClip(snapshot: ProjectSnapshotV1, clip: ClipV1, range: TimeRange): ClipV1 | null {
  const from = Math.max(clip.timelineStartUs, range.startUs);
  const to = Math.min(endOf(clip), range.endUs);
  if (to <= from) return null;
  const still = clip.assetId === null || snapshot.assets[clip.assetId]?.kind === "image";
  const cutStart = from - clip.timelineStartUs;
  const cropped: ClipV1 = {
    ...clip,
    timelineStartUs: from - range.startUs,
    timelineDurationUs: to - from,
  };
  if (still) {
    // Pictures and generated Clips show the same at every moment.
    cropped.sourceDurationUs =
      clip.sourceDurationUs === clip.timelineDurationUs ? to - from : clip.sourceDurationUs;
  } else {
    const start = sourceOffsetAt(clip, cutStart);
    const end = sourceOffsetAt(clip, to - clip.timelineStartUs);
    cropped.sourceStartUs = clip.sourceStartUs + start;
    cropped.sourceDurationUs = Math.max(1, end - start);
  }
  // A fade at an edge that was cut away no longer starts or ends there.
  if (from > clip.timelineStartUs) delete cropped.fadeInUs;
  if (to < endOf(clip)) delete cropped.fadeOutUs;
  return cropped;
}

export function cropVariantToRange(
  snapshot: ProjectSnapshotV1,
  variantId: string,
  range: TimeRange,
): ProjectSnapshotV1 {
  const variant = snapshot.variants[variantId];
  if (variant === undefined) throw new RangeError(`Unknown variant ${variantId}`);
  const tracks = variant.tracks.map((track) => {
    const whole = new Set<string>();
    const clips = track.clips.flatMap((clip) => {
      const cropped = cropClip(snapshot, clip, range);
      if (cropped === null) return [];
      if (clip.timelineStartUs >= range.startUs && endOf(clip) <= range.endUs) whole.add(clip.id);
      return [cropped];
    });
    const transitions = track.transitions?.filter(
      (transition) =>
        (transition.fromClipId === null || whole.has(transition.fromClipId)) &&
        (transition.toClipId === null || whole.has(transition.toClipId)),
    );
    return {
      ...track,
      clips,
      ...(transitions === undefined ? {} : { transitions }),
    };
  });
  const cropped: TimelineVariantV1 = structuredClone({
    ...variant,
    tracks,
    durationUs: Math.max(0, ...tracks.flatMap((track) => track.clips.map((clip) => endOf(clip)))),
    ...(variant.markers === undefined
      ? {}
      : {
          markers: variant.markers
            .filter((marker) => marker.atUs >= range.startUs && marker.atUs < range.endUs)
            .map((marker) => ({ ...marker, atUs: marker.atUs - range.startUs })),
        }),
  });
  pruneClipFades(cropped);
  return { ...snapshot, variants: { ...snapshot.variants, [variantId]: cropped } };
}
