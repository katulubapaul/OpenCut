import type { ClipV1, SourceAssetV1, TrackV1 } from "@opencut/contracts";
import { bundledFont } from "@opencut/fonts";
import {
  cutsOf,
  isTransitionKind,
  maxCutTransitionUs,
  maxEdgeTransitionUs,
} from "@opencut/transitions";

/*
 * Rules for Transitions, text styles, and overlay animation (Requirements 2, 5, 7).
 * Problems are reported as `[path, message]` pairs; domain-models.ts turns them into
 * validation issues.
 */

export type OverlayIssue = readonly [path: readonly (string | number)[], message: string];

/** Transitions on a Track, or none for Tracks made before Transitions existed. */
export function transitionsOf(
  track: Pick<TrackV1, "transitions">,
): NonNullable<TrackV1["transitions"]> {
  return track.transitions ?? [];
}

/** A Clip's opacity: 1 for Clips made before overlay opacity existed. */
export function clipOpacity(clip: Pick<ClipV1, "opacity">): number {
  return clip.opacity ?? 1;
}

/** A Clip's animation, or null. */
export function clipAnimation(
  clip: Pick<ClipV1, "animation">,
): NonNullable<ClipV1["animation"]> | null {
  return clip.animation ?? null;
}

/** Track-level rules that need no Source Assets. */
export function trackOverlayIssues(track: TrackV1): OverlayIssue[] {
  const issues: OverlayIssue[] = [];
  const clips = new Map(track.clips.map((clip) => [clip.id, clip]));
  const cuts = new Set(cutsOf(track).map((cut) => `${cut.fromClipId}\u0000${cut.toClipId}`));
  const ids = new Set<string>();
  // Each Clip edge carries at most one Transition: its start (in) and its end (out).
  const starts = new Set<string>();
  const ends = new Set<string>();

  transitionsOf(track).forEach((transition, index) => {
    const path = ["transitions", index];
    if (ids.has(transition.id))
      issues.push([[...path, "id"], `Duplicate Transition id ${transition.id}`]);
    ids.add(transition.id);
    if (!isTransitionKind(transition.kind)) {
      issues.push([[...path, "kind"], `Unknown Transition Kind ${transition.kind}`]);
    }
    if (track.kind !== "video" && track.kind !== "graphic") {
      issues.push([path, "Transitions belong on video or graphic Tracks"]);
    }
    for (const clipId of [transition.fromClipId, transition.toClipId]) {
      if (clipId !== null && !clips.has(clipId)) {
        issues.push([path, `Transition references Clip ${clipId}, which is not on this Track`]);
      }
      const effect = clipId === null ? undefined : clips.get(clipId)?.generatedContent?.type;
      if (effect === "blur" || effect === "zoom") {
        issues.push([path, `A ${effect} cannot have a Transition`]);
      }
    }
    const { fromClipId, toClipId } = transition;
    if (fromClipId !== null && toClipId !== null && !cuts.has(`${fromClipId}\u0000${toClipId}`)) {
      issues.push([path, "A Transition between two Clips needs them to touch (a Cut)"]);
    }
    if (fromClipId !== null) {
      if (ends.has(fromClipId))
        issues.push([path, `Clip ${fromClipId} already has a Transition at its end`]);
      ends.add(fromClipId);
    }
    if (toClipId !== null) {
      if (starts.has(toClipId))
        issues.push([path, `Clip ${toClipId} already has a Transition at its start`]);
      starts.add(toClipId);
    }
  });

  track.clips.forEach((clip, index) => {
    const path = ["clips", index];
    const animation = clipAnimation(clip);
    if ((animation !== null || clip.opacity !== undefined) && track.kind !== "graphic") {
      issues.push([path, "Opacity and animation belong to overlays on graphic Tracks"]);
    }
    for (const [keyIndex, keyframe] of (animation?.keyframes ?? []).entries()) {
      if (keyframe.atUs > clip.timelineDurationUs) {
        issues.push([
          [...path, "animation", "keyframes", keyIndex, "atUs"],
          "Keyframes must be within the Clip",
        ]);
      }
    }
    const content = clip.generatedContent;
    if (
      content?.type === "text" &&
      content.textStyle !== undefined &&
      bundledFont(content.textStyle.fontId) === undefined
    ) {
      issues.push([
        [...path, "generatedContent", "textStyle", "fontId"],
        `Unknown font ${content.textStyle.fontId}`,
      ]);
    }
  });
  return issues;
}

/** Transition durations within the Handles and Clip lengths (Requirement 2.5). */
export function transitionDurationIssues(
  track: TrackV1,
  assets: Readonly<Record<string, SourceAssetV1>>,
): OverlayIssue[] {
  const clips = new Map(track.clips.map((clip) => [clip.id, clip]));
  const issues: OverlayIssue[] = [];
  transitionsOf(track).forEach((transition, index) => {
    const from = transition.fromClipId === null ? undefined : clips.get(transition.fromClipId);
    const to = transition.toClipId === null ? undefined : clips.get(transition.toClipId);
    const max =
      from !== undefined && to !== undefined
        ? maxCutTransitionUs(from, to, assets)
        : from !== undefined
          ? maxEdgeTransitionUs(from)
          : to !== undefined
            ? maxEdgeTransitionUs(to)
            : null;
    if (max !== null && transition.durationUs > max) {
      issues.push([
        ["transitions", index, "durationUs"],
        `Transition is longer than the ${String(max)} µs its Clips allow`,
      ]);
    }
  });
  return issues;
}
