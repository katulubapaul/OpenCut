import type {
  ClipV1,
  EditCommandV1,
  EditPlanItemV1,
  ProjectSnapshotV1,
  TimeRange,
} from "@opencut/contracts";
import { validateEditCommand } from "@opencut/timeline-core";

import type { DraftItem } from "./draft.js";

/*
 * Applying approved Edit Plan items (Requirements 4.4, 4.6).
 *
 * Items are written against the Timeline as it was when the plan was made. Approving a
 * removal ripples everything after it earlier, so before each item is applied it is
 * re-anchored: times are mapped through the removals already applied (`removed`, in plan
 * time), and caption items are matched to the Clips as they are now. An item whose place
 * was removed, whose target is gone, or that the Timeline no longer accepts is reported
 * with a plain reason instead of being applied.
 *
 * `removed` is sorted and merged; `mergeRemoved` keeps it so.
 */

export function mergeRemoved(removed: readonly TimeRange[], added: TimeRange): TimeRange[] {
  const all = [...removed, added].sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs);
  const merged: TimeRange[] = [];
  for (const range of all) {
    const last = merged.at(-1);
    if (last !== undefined && range.startUs <= last.endUs) {
      merged[merged.length - 1] = {
        startUs: last.startUs,
        endUs: Math.max(last.endUs, range.endUs),
      };
    } else merged.push({ ...range });
  }
  return merged;
}

/** Plan time to current Timeline time: times inside a removed range map to its start. */
export function mapThroughRemovals(removed: readonly TimeRange[], timeUs: number): number {
  let shift = 0;
  for (const range of removed) {
    if (range.startUs >= timeUs) break;
    shift += Math.min(timeUs, range.endUs) - range.startUs;
  }
  return timeUs - shift;
}

export type RebaseResult =
  | {
      readonly ok: true;
      readonly command: EditCommandV1;
      readonly range: TimeRange | null;
      /** The removal in plan time to add to `removed` once applied. */
      readonly removal: TimeRange | null;
    }
  | { readonly ok: false; readonly reason: string };

const fail = (reason: string): RebaseResult => ({ ok: false, reason });

function findClip(snapshot: ProjectSnapshotV1, clipId: string) {
  const variant = snapshot.variants[snapshot.activeVariantId];
  for (const track of variant?.tracks ?? []) {
    const clip = track.clips.find((candidate) => candidate.id === clipId);
    if (clip !== undefined) return { track, clip };
  }
  return undefined;
}

export function rebaseItem(
  snapshot: ProjectSnapshotV1,
  item: EditPlanItemV1,
  operation: DraftItem,
  removed: readonly TimeRange[],
): RebaseResult {
  const variant = snapshot.variants[snapshot.activeVariantId];
  if (variant === undefined) return fail("The project has no timeline.");
  const planned = item.affectedRange;
  let result: RebaseResult;

  switch (operation.op) {
    case "remove_range": {
      if (planned === null) return fail("This change has no time range.");
      const range = {
        startUs: mapThroughRemovals(removed, planned.startUs),
        endUs: mapThroughRemovals(removed, planned.endUs),
      };
      if (range.endUs <= range.startUs)
        return fail("This part was already removed by another approved change.");
      result = {
        ok: true,
        command: { type: "remove_timeline_range", variantId: variant.id, range },
        range,
        removal: planned,
      };
      break;
    }
    case "add_chapter_marker":
    case "add_title_card":
    case "add_emphasis": {
      if (planned === null || item.command.type !== "add_clip")
        return fail("This change cannot be placed.");
      const range = {
        startUs: mapThroughRemovals(removed, planned.startUs),
        endUs: mapThroughRemovals(removed, planned.endUs),
      };
      if (range.endUs <= range.startUs)
        return fail("The part of the timeline this belonged to was removed.");
      const durationUs = range.endUs - range.startUs;
      const clip: ClipV1 = {
        ...item.command.clip,
        timelineStartUs: range.startUs,
        timelineDurationUs: durationUs,
        sourceDurationUs: durationUs,
      };
      result = {
        ok: true,
        command: { ...item.command, variantId: variant.id, clip },
        range,
        removal: null,
      };
      break;
    }
    case "update_caption": {
      const found = findClip(snapshot, operation.clip);
      if (found === undefined || found.clip.generatedContent?.type !== "caption")
        return fail("The caption was removed or changed.");
      const range = {
        startUs: found.clip.timelineStartUs,
        endUs: found.clip.timelineStartUs + found.clip.timelineDurationUs,
      };
      result = {
        ok: true,
        command: {
          type: "update_caption",
          variantId: variant.id,
          trackId: found.track.id,
          clipId: found.clip.id,
          text: operation.text,
          range,
          style: found.clip.generatedContent.style,
        },
        range,
        removal: null,
      };
      break;
    }
    case "style_captions": {
      const track = variant.tracks.find((candidate) => candidate.id === operation.track);
      if (track === undefined || track.kind !== "caption" || track.clips.length === 0)
        return fail("The caption track was removed or has no captions.");
      const overrides = Object.fromEntries(
        Object.entries(operation.style).filter(([, value]) => value !== undefined),
      );
      const clips: ClipV1[] = track.clips.map((clip) =>
        clip.generatedContent?.type === "caption"
          ? {
              ...clip,
              generatedContent: {
                ...clip.generatedContent,
                style: { ...clip.generatedContent.style, ...overrides },
              },
            }
          : clip,
      );
      result = {
        ok: true,
        command: { type: "set_caption_clips", variantId: variant.id, trackId: track.id, clips },
        range: {
          startUs: Math.min(...clips.map((clip) => clip.timelineStartUs)),
          endUs: Math.max(...clips.map((clip) => clip.timelineStartUs + clip.timelineDurationUs)),
        },
        removal: null,
      };
      break;
    }
  }
  const validation = validateEditCommand(snapshot, result.command);
  return validation.valid ? result : fail("The timeline no longer accepts this change.");
}
