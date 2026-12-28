import type {
  ClipV1,
  EditCommandV1,
  ProjectSnapshotV1,
  TimeRange,
  TranscriptV1,
  TranscriptWordV1,
} from "@opencut/contracts";

import { reduceEditCommand, validateEditCommand } from "./command-reducer.js";

/*
 * Mapping between Transcript time and Timeline time (Requirements 3.2, 3.3).
 *
 * A Transcript belongs to a Source Asset and uses its source time. A Clip that references
 * that asset shows source [sourceStart, sourceStart + sourceDuration) at Timeline
 * [timelineStart, timelineStart + timelineDuration), linearly. A source range therefore
 * appears on the Timeline wherever Clips of its asset cover it: possibly several times,
 * or not at all. Ranges found on different Tracks at the same Timeline position (a video
 * Clip and its separate audio Clip) are merged.
 *
 * Removing transcript words proposes one `remove_timeline_range` command per mapped
 * interval. The commands are ordered from the latest interval to the earliest, so
 * removing one never moves the next; applied in that order they remove exactly the
 * mapped intervals and ripple later Clips earlier by the removed durations.
 */

export interface TimelineOccurrence {
  readonly trackId: string;
  readonly clipId: string;
  readonly range: TimeRange;
}

/** Timeline position of source time `sourceUs` inside a Clip, rounded down. */
function timelineAt(clip: ClipV1, sourceUs: number): number {
  const offset = sourceUs - clip.sourceStartUs;
  return (
    clip.timelineStartUs + Math.floor((offset * clip.timelineDurationUs) / clip.sourceDurationUs)
  );
}

/** Where each Clip of `assetId` shows any part of `sourceRange`. */
export function findSourceRangeOnTimeline(
  snapshot: ProjectSnapshotV1,
  assetId: string,
  sourceRange: TimeRange,
  variantId: string = snapshot.activeVariantId,
): TimelineOccurrence[] {
  const variant = snapshot.variants[variantId];
  if (variant === undefined) return [];
  const occurrences: TimelineOccurrence[] = [];
  for (const track of variant.tracks) {
    for (const clip of track.clips) {
      if (clip.assetId !== assetId) continue;
      const sourceStart = Math.max(sourceRange.startUs, clip.sourceStartUs);
      const sourceEnd = Math.min(sourceRange.endUs, clip.sourceStartUs + clip.sourceDurationUs);
      if (sourceEnd <= sourceStart) continue;
      const startUs = timelineAt(clip, sourceStart);
      const endUs = Math.min(
        clip.timelineStartUs + clip.timelineDurationUs,
        sourceEnd === clip.sourceStartUs + clip.sourceDurationUs
          ? clip.timelineStartUs + clip.timelineDurationUs
          : timelineAt(clip, sourceEnd),
      );
      if (endUs > startUs)
        occurrences.push({ trackId: track.id, clipId: clip.id, range: { startUs, endUs } });
    }
  }
  return occurrences.sort(
    (a, b) => a.range.startUs - b.range.startUs || a.range.endUs - b.range.endUs,
  );
}

/** Sorted, merged union of ranges. Touching ranges are merged. */
export function mergeTimeRanges(ranges: readonly TimeRange[]): TimeRange[] {
  const sorted = [...ranges].sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs);
  const merged: TimeRange[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && range.startUs <= last.endUs) {
      merged[merged.length - 1] = {
        startUs: last.startUs,
        endUs: Math.max(last.endUs, range.endUs),
      };
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

/** The source interval covered by a set of words: from the first start to the last end. */
export function wordsSourceRange(words: readonly TranscriptWordV1[]): TimeRange | null {
  if (words.length === 0) return null;
  return {
    startUs: Math.min(...words.map((word) => word.startUs)),
    endUs: Math.max(...words.map((word) => word.endUs)),
  };
}

export interface TranscriptRemovalProposal {
  readonly assetId: string;
  readonly sourceRange: TimeRange;
  /** Timeline intervals to remove, earliest first. */
  readonly ranges: readonly TimeRange[];
  /** Commands to apply in order (latest interval first). */
  readonly commands: readonly EditCommandV1[];
  readonly removedDurationUs: number;
}

export type TranscriptRemovalResult =
  | { readonly ok: true; readonly proposal: TranscriptRemovalProposal }
  | { readonly ok: false; readonly reason: string };

/**
 * Proposes removal of a source range of `assetId` from the Timeline. Never changes the
 * snapshot. Each command is checked against the state the previous ones produce.
 */
export function proposeTranscriptRemoval(
  snapshot: ProjectSnapshotV1,
  assetId: string,
  sourceRange: TimeRange,
  variantId: string = snapshot.activeVariantId,
): TranscriptRemovalResult {
  if (sourceRange.endUs <= sourceRange.startUs) {
    return { ok: false, reason: "Select at least one word to remove." };
  }
  const ranges = mergeTimeRanges(
    findSourceRangeOnTimeline(snapshot, assetId, sourceRange, variantId).map((item) => item.range),
  );
  if (ranges.length === 0) {
    return { ok: false, reason: "The selected words are not on the timeline." };
  }
  const commands: EditCommandV1[] = [...ranges]
    .reverse()
    .map((range) => ({ type: "remove_timeline_range", variantId, range }));
  let scratch = snapshot;
  for (const command of commands) {
    const validation = validateEditCommand(scratch, command);
    if (!validation.valid) {
      return {
        ok: false,
        reason: "This part cannot be removed exactly. Select slightly more or fewer words.",
      };
    }
    scratch = reduceEditCommand(scratch, command);
  }
  return {
    ok: true,
    proposal: {
      assetId,
      sourceRange: { ...sourceRange },
      ranges,
      commands,
      removedDurationUs: ranges.reduce((total, range) => total + range.endUs - range.startUs, 0),
    },
  };
}

/** Source time of `assetId` shown at Timeline time `timeUs`, if any Clip of it is there. */
export function sourceTimeAtTimeline(
  snapshot: ProjectSnapshotV1,
  assetId: string,
  timeUs: number,
  variantId: string = snapshot.activeVariantId,
): number | null {
  const variant = snapshot.variants[variantId];
  for (const track of variant?.tracks ?? []) {
    for (const clip of track.clips) {
      if (clip.assetId !== assetId) continue;
      if (timeUs < clip.timelineStartUs || timeUs >= clip.timelineStartUs + clip.timelineDurationUs)
        continue;
      const offset = timeUs - clip.timelineStartUs;
      return (
        clip.sourceStartUs + Math.floor((clip.sourceDurationUs * offset) / clip.timelineDurationUs)
      );
    }
  }
  return null;
}

/** The word of `transcript` containing source time `sourceUs` (half-open), if any. */
export function wordAtSourceTime(
  transcript: TranscriptV1,
  sourceUs: number,
): TranscriptWordV1 | null {
  for (const segment of transcript.segments) {
    if (sourceUs < segment.startUs || sourceUs >= segment.endUs) continue;
    for (const word of segment.words) {
      if (sourceUs >= word.startUs && sourceUs < word.endUs) return word;
    }
  }
  return null;
}
