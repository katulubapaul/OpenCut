import type {
  ClipV1,
  EditCommandV1,
  ProjectSnapshotV1,
  TextStyleV1,
  TimelineVariantV1,
  TrackV1,
  TransitionV1,
} from "@opencut/contracts";
import {
  cutsOf,
  isTransitionKind,
  maxCutTransitionUs,
  maxEdgeTransitionUs,
} from "@opencut/transitions";

import { transitionsOf, trackOverlayIssues } from "./overlay-invariants.js";
import { placeTitlePreset, titlePreset } from "./title-presets.js";

/*
 * Validation and reduction of the Transition and overlay commands, and the clean-up that
 * runs after every edit: Transitions whose Clips no longer meet are removed in the same
 * edit (Requirement 2.7), and ones made too long by a trim are shortened.
 */

export type OverlayCommand = Extract<
  EditCommandV1,
  {
    type:
      | "set_transition"
      | "remove_transition"
      | "apply_transition_to_track"
      | "set_clip_transform"
      | "update_text"
      | "set_clip_animation"
      | "apply_title_preset"
      | "style_text_overlays";
  }
>;

export function isOverlayCommand(command: EditCommandV1): command is OverlayCommand {
  return (
    command.type === "set_transition" ||
    command.type === "remove_transition" ||
    command.type === "apply_transition_to_track" ||
    command.type === "set_clip_transform" ||
    command.type === "update_text" ||
    command.type === "set_clip_animation" ||
    command.type === "apply_title_preset" ||
    command.type === "style_text_overlays"
  );
}

/** The longest a Transition may be on a Track, or null when its Clips are missing. */
export function maxTransitionUs(
  track: Pick<TrackV1, "clips">,
  transition: Pick<TransitionV1, "fromClipId" | "toClipId">,
  assets: ProjectSnapshotV1["assets"],
): number | null {
  const find = (id: string | null) =>
    id === null ? undefined : track.clips.find((clip) => clip.id === id);
  const from = find(transition.fromClipId);
  const to = find(transition.toClipId);
  if (transition.fromClipId !== null && from === undefined) return null;
  if (transition.toClipId !== null && to === undefined) return null;
  if (from !== undefined && to !== undefined) return maxCutTransitionUs(from, to, assets);
  const only = from ?? to;
  return only === undefined ? null : maxEdgeTransitionUs(only);
}

/** The Track's Transitions with `transition` in place of any it replaces. */
function placed(track: TrackV1, transition: TransitionV1): TransitionV1[] {
  return [
    ...transitionsOf(track).filter(
      (existing) =>
        existing.id !== transition.id &&
        !(transition.fromClipId !== null && existing.fromClipId === transition.fromClipId) &&
        !(transition.toClipId !== null && existing.toClipId === transition.toClipId),
    ),
    transition,
  ];
}

function overlayClip(
  variant: TimelineVariantV1,
  trackId: string,
  clipId: string,
  errors: string[],
): { track: TrackV1; clip: ClipV1 } | null {
  const track = variant.tracks.find((candidate) => candidate.id === trackId);
  const clip = track?.clips.find((candidate) => candidate.id === clipId);
  if (track === undefined) errors.push(`Unknown track ${trackId}`);
  else if (clip === undefined) errors.push(`Unknown clip ${clipId}`);
  else if (track.kind !== "graphic")
    errors.push(`Clip ${clipId} is not an overlay on a graphic track`);
  return track === undefined || clip === undefined ? null : { track, clip };
}

export function validateOverlayCommand(
  snapshot: ProjectSnapshotV1,
  variant: TimelineVariantV1,
  command: OverlayCommand,
  errors: string[],
): void {
  switch (command.type) {
    case "set_transition": {
      const track = variant.tracks.find((candidate) => candidate.id === command.trackId);
      if (track === undefined) {
        errors.push(`Unknown track ${command.trackId}`);
        return;
      }
      const issues = trackOverlayIssues({
        ...track,
        transitions: placed(track, command.transition),
      });
      for (const [, message] of issues) errors.push(message);
      if (issues.length > 0) return;
      const max = maxTransitionUs(track, command.transition, snapshot.assets);
      if (max !== null && max < 2) {
        errors.push("These Clips have no spare media around the Cut for a Transition");
      }
      return;
    }
    case "remove_transition": {
      const track = variant.tracks.find((candidate) => candidate.id === command.trackId);
      if (track === undefined) errors.push(`Unknown track ${command.trackId}`);
      else if (!transitionsOf(track).some((transition) => transition.id === command.transitionId)) {
        errors.push(`Unknown transition ${command.transitionId}`);
      }
      return;
    }
    case "apply_transition_to_track": {
      const track = variant.tracks.find((candidate) => candidate.id === command.trackId);
      if (track === undefined) errors.push(`Unknown track ${command.trackId}`);
      else if (track.kind !== "video" && track.kind !== "graphic") {
        errors.push("Transitions belong on video or graphic Tracks");
      } else if (cutsOf(track).length === 0) errors.push(`Track ${track.id} has no Cuts`);
      if (!isTransitionKind(command.kind)) errors.push(`Unknown Transition Kind ${command.kind}`);
      return;
    }
    case "set_clip_transform":
    case "set_clip_animation":
      overlayClip(variant, command.trackId, command.clipId, errors);
      if (command.type === "set_clip_animation") {
        const found = variant.tracks
          .find((track) => track.id === command.trackId)
          ?.clips.find((clip) => clip.id === command.clipId);
        for (const keyframe of command.animation?.keyframes ?? []) {
          if (found !== undefined && keyframe.atUs > found.timelineDurationUs) {
            errors.push("Keyframes must be within the Clip");
            break;
          }
        }
      }
      return;
    case "update_text":
    case "apply_title_preset": {
      const found = overlayClip(variant, command.trackId, command.clipId, errors);
      if (found !== null && found.clip.generatedContent?.type !== "text") {
        errors.push(`Clip ${command.clipId} is not a Text Overlay`);
      }
      if (command.type === "apply_title_preset" && titlePreset(command.presetId) === undefined) {
        errors.push(`Unknown title preset ${command.presetId}`);
      }
      if (command.type === "update_text") {
        errors.push(...textIssues(command.text, command.textStyle));
      }
      return;
    }
    case "style_text_overlays": {
      const seen = new Set<string>();
      for (const target of command.targets) {
        const key = `${target.trackId}\u0000${target.clipId}`;
        if (seen.has(key)) errors.push(`Clip ${target.clipId} is listed twice`);
        seen.add(key);
        const before = errors.length;
        const found = overlayClip(variant, target.trackId, target.clipId, errors);
        if (found === null || errors.length > before) continue;
        if (found.clip.generatedContent?.type !== "text") {
          errors.push(`Clip ${target.clipId} is not a Text Overlay`);
          continue;
        }
        errors.push(...textIssues(found.clip.generatedContent.text, command.textStyle));
        for (const keyframe of command.animation?.keyframes ?? []) {
          if (keyframe.atUs > found.clip.timelineDurationUs) {
            errors.push("Keyframes must be within the Clip");
            break;
          }
        }
      }
      return;
    }
  }
}

/** Problems with a Text Overlay's text and style, from the overlay invariants. */
function textIssues(text: string, textStyle: TextStyleV1): string[] {
  return trackOverlayIssues({
    id: "check",
    kind: "graphic",
    order: 0,
    rippleEnabled: false,
    clips: [
      {
        id: "check",
        assetId: null,
        timelineStartUs: 0,
        timelineDurationUs: 1,
        sourceStartUs: 0,
        sourceDurationUs: 1,
        transform: null,
        gain: null,
        generatedContent: {
          type: "text",
          text,
          style: {
            fontFamily: "Inter",
            fontSizePx: 1,
            color: "#fff",
            backgroundColor: null,
            align: "center",
          },
          textStyle,
        },
      },
    ],
  }).map(([, message]) => message);
}

/** Applies a validated overlay command to a cloned variant. */
export function reduceOverlayCommand(
  snapshot: ProjectSnapshotV1,
  variant: TimelineVariantV1,
  command: OverlayCommand,
): void {
  if (command.type === "style_text_overlays") {
    for (const target of command.targets) {
      const clip = variant.tracks
        .find((candidate) => candidate.id === target.trackId)
        ?.clips.find((candidate) => candidate.id === target.clipId);
      if (clip?.generatedContent?.type !== "text")
        throw new Error("Validated text clip is missing");
      clip.generatedContent = {
        ...clip.generatedContent,
        textStyle: structuredClone(command.textStyle),
      };
      if (command.animation !== undefined) clip.animation = structuredClone(command.animation);
    }
    return;
  }
  const track = variant.tracks.find((candidate) => candidate.id === command.trackId);
  if (track === undefined) throw new Error(`Validated track ${command.trackId} is missing`);
  const clip = (id: string) => {
    const found = track.clips.find((candidate) => candidate.id === id);
    if (found === undefined) throw new Error(`Validated clip ${id} is missing`);
    return found;
  };
  switch (command.type) {
    case "set_transition": {
      const max = maxTransitionUs(track, command.transition, snapshot.assets) ?? 0;
      const durationUs = Math.min(command.transition.durationUs, max);
      track.transitions = placed(track, { ...structuredClone(command.transition), durationUs });
      return;
    }
    case "remove_transition":
      track.transitions = transitionsOf(track).filter((item) => item.id !== command.transitionId);
      return;
    case "apply_transition_to_track": {
      let transitions = transitionsOf(track);
      const blurs = new Set(
        track.clips
          .filter(
            (item) =>
              item.generatedContent?.type === "blur" || item.generatedContent?.type === "zoom",
          )
          .map((item) => item.id),
      );
      for (const cut of cutsOf(track)) {
        // Blurs and zooms take no part in Transitions.
        if (blurs.has(cut.fromClipId) || blurs.has(cut.toClipId)) continue;
        const max = maxTransitionUs(track, cut, snapshot.assets) ?? 0;
        if (max < 2) continue;
        const id = `${command.idPrefix}~${cut.fromClipId}`.slice(0, 256);
        transitions = placed(
          { ...track, transitions },
          {
            id,
            kind: command.kind,
            fromClipId: cut.fromClipId,
            toClipId: cut.toClipId,
            durationUs: Math.min(command.durationUs, max),
            easing: command.easing,
            audioCrossfade: command.audioCrossfade,
          },
        );
      }
      track.transitions = transitions;
      return;
    }
    case "set_clip_transform": {
      const target = clip(command.clipId);
      target.transform = structuredClone(command.transform);
      target.opacity = command.opacity;
      return;
    }
    case "update_text": {
      const target = clip(command.clipId);
      if (target.generatedContent?.type !== "text")
        throw new Error("Validated text clip is missing");
      target.generatedContent = {
        ...target.generatedContent,
        text: command.text,
        textStyle: structuredClone(command.textStyle),
      };
      return;
    }
    case "set_clip_animation":
      clip(command.clipId).animation = structuredClone(command.animation);
      return;
    case "apply_title_preset": {
      const target = clip(command.clipId);
      const preset = titlePreset(command.presetId);
      if (preset === undefined || target.generatedContent?.type !== "text") {
        throw new Error("Validated title preset is missing");
      }
      const result = placeTitlePreset(preset, variant);
      target.generatedContent = { ...target.generatedContent, textStyle: result.textStyle };
      target.transform = result.transform;
      target.animation = result.animation;
      return;
    }
  }
}

/**
 * After any edit: removes Transitions whose Clips left the Track or no longer meet at a
 * Cut, and shortens ones the Clips no longer allow. Tracks without Transitions are left
 * as they are, so Projects that never used them keep their exact shape.
 */
export function pruneTransitions(
  variant: TimelineVariantV1,
  assets: ProjectSnapshotV1["assets"],
): void {
  for (const track of variant.tracks) {
    if (track.transitions === undefined) continue;
    const ids = new Set(track.clips.map((item) => item.id));
    const cuts = new Set(cutsOf(track).map((cut) => `${cut.fromClipId}\u0000${cut.toClipId}`));
    track.transitions = track.transitions.flatMap((transition) => {
      const { fromClipId, toClipId } = transition;
      if (
        (fromClipId !== null && !ids.has(fromClipId)) ||
        (toClipId !== null && !ids.has(toClipId))
      ) {
        return [];
      }
      if (fromClipId !== null && toClipId !== null && !cuts.has(`${fromClipId}\u0000${toClipId}`)) {
        return [];
      }
      const max = maxTransitionUs(track, transition, assets) ?? 0;
      if (max < 2) return [];
      return [transition.durationUs > max ? { ...transition, durationUs: max } : transition];
    });
  }
}

/** Transitions in `before` that an edit removed, for announcing them (Requirement 2.7). */
export function removedTransitions(
  before: TimelineVariantV1,
  after: TimelineVariantV1,
): TransitionV1[] {
  const kept = new Set(
    after.tracks.flatMap((track) => transitionsOf(track).map((item) => item.id)),
  );
  return before.tracks.flatMap((track) =>
    transitionsOf(track).filter((item) => !kept.has(item.id)),
  );
}
