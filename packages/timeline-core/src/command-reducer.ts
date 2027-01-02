import { safeZonePresetFor } from "@opencut/contracts";
import type {
  ClipV1,
  EditCommandV1,
  ProjectSnapshotV1,
  SourceAssetV1,
  TimeRange,
  TimelineVariantV1,
  TrackV1,
} from "@opencut/contracts";

import {
  pruneTransitions,
  reduceOverlayCommand,
  validateOverlayCommand,
} from "./overlay-commands.js";
import {
  pruneClipFades,
  reduceClipAudioCommand,
  splitClipFades,
  validateClipAudioCommand,
} from "./audio-commands.js";
import { reduceClipSpeedCommand, validateClipSpeedCommand } from "./speed-commands.js";
import { reduceMarkerCommand, validateMarkerCommand } from "./marker-commands.js";
import { reduceDuckingCommand, validateDuckingCommand } from "./ducking-commands.js";
import {
  reduceClipChromaKeyCommand,
  reduceClipEquationCommand,
  validateClipEquationCommand,
  reduceClipColorCommand,
  validateClipChromaKeyCommand,
  validateClipColorCommand,
} from "./color-commands.js";
import { reduceBlurCommand, validateBlurCommand } from "./blur-commands.js";
import { reduceZoomCommand, validateZoomCommand } from "./zoom-commands.js";
import { reduceSpeedUpCommand, validateSpeedUpCommand } from "./dead-time.js";
import { reduceGapCommand, validateGapCommand } from "./gap-commands.js";
import { reduceReplaceAsset, validateReplaceAsset } from "./replace-asset.js";
import {
  annotationLabelError,
  reduceAnnotationCommand,
  validateAnnotationCommand,
} from "./annotation-commands.js";
import {
  freezeSplitsClip,
  placeFreezeFrame,
  validateFreezeFrame,
  type FreezeFrameCommand,
} from "./freeze-frame.js";

export interface CommandValidationSuccess {
  readonly valid: true;
}

export interface CommandValidationFailure {
  readonly valid: false;
  readonly errors: readonly string[];
}

export type CommandValidationResult = CommandValidationSuccess | CommandValidationFailure;

export class InvalidEditCommandError extends Error {
  public readonly errors: readonly string[];

  public constructor(errors: readonly string[]) {
    super(`Invalid edit command: ${errors.join("; ")}`);
    this.name = "InvalidEditCommandError";
    this.errors = errors;
  }
}

const VALID_RESULT: CommandValidationSuccess = { valid: true };

function safeEnd(startUs: number, durationUs: number): number | null {
  const endUs = startUs + durationUs;
  return Number.isSafeInteger(endUs) ? endUs : null;
}

function findTrack(variant: TimelineVariantV1, trackId: string): TrackV1 | undefined {
  return variant.tracks.find((track) => track.id === trackId);
}

function findClip(track: TrackV1, clipId: string): ClipV1 | undefined {
  return track.clips.find((clip) => clip.id === clipId);
}

function allClipIds(variant: TimelineVariantV1): Set<string> {
  return new Set(variant.tracks.flatMap((track) => track.clips.map((clip) => clip.id)));
}

function isAssetCompatible(track: TrackV1, asset: SourceAssetV1): boolean {
  return (
    (track.kind === "video" && (asset.kind === "video" || asset.kind === "image")) ||
    (track.kind === "audio" && (asset.kind === "audio" || asset.kind === "video")) ||
    (track.kind === "graphic" && asset.kind === "image")
  );
}

function generatedTrackKind(clip: ClipV1): TrackV1["kind"] | null {
  switch (clip.generatedContent?.type) {
    case "caption":
      return "caption";
    case "text":
    case "chapter_marker":
    case "emphasis":
    case "blur":
    case "zoom":
    case "annotation":
      return "graphic";
    case undefined:
      return null;
  }
}

function validateClipForTrack(
  snapshot: ProjectSnapshotV1,
  track: TrackV1,
  clip: ClipV1,
  errors: string[],
): void {
  const timelineEndUs = safeEnd(clip.timelineStartUs, clip.timelineDurationUs);
  const sourceEndUs = safeEnd(clip.sourceStartUs, clip.sourceDurationUs);
  if (timelineEndUs === null) errors.push(`Clip ${clip.id} has an unsafe timeline endpoint`);
  if (sourceEndUs === null) errors.push(`Clip ${clip.id} has an unsafe source endpoint`);

  if (clip.assetId !== null && clip.generatedContent !== null) {
    errors.push(`Clip ${clip.id} cannot reference an asset and generated content together`);
    return;
  }

  if (clip.assetId === null) {
    if (clip.generatedContent?.type === "annotation") {
      const labelError = annotationLabelError(clip.id, clip.generatedContent);
      if (labelError !== null) errors.push(labelError);
    }
    const requiredTrackKind = generatedTrackKind(clip);
    if (requiredTrackKind === null) {
      errors.push(`Clip ${clip.id} must reference an asset or generated content`);
    } else if (track.kind !== requiredTrackKind) {
      errors.push(`Generated clip ${clip.id} is incompatible with ${track.kind} track ${track.id}`);
    }
    return;
  }

  const asset = snapshot.assets[clip.assetId];
  if (asset === undefined) {
    errors.push(`Clip ${clip.id} references missing asset ${clip.assetId}`);
    return;
  }

  if (!isAssetCompatible(track, asset)) {
    errors.push(`Asset ${asset.id} is incompatible with ${track.kind} track ${track.id}`);
  }

  // A still picture has no length of its own (it is probed as 5 s), so it can be held for
  // as long as the Clip lasts: a slide while the teacher talks, a title card.
  if (sourceEndUs !== null && sourceEndUs > asset.probe.durationUs && asset.kind !== "image") {
    errors.push(`Clip ${clip.id} source range exceeds asset ${asset.id}`);
  }
}

function sourceOffsetAt(clip: ClipV1, timelineOffsetUs: number): number {
  if (timelineOffsetUs <= 0) return 0;
  if (timelineOffsetUs >= clip.timelineDurationUs) return clip.sourceDurationUs;
  return Math.floor((clip.sourceDurationUs * timelineOffsetUs) / clip.timelineDurationUs);
}

function rangeRightClipId(clipId: string, range: TimeRange): string {
  const suffix = `~range-${range.startUs}-${range.endUs}`;
  return `${clipId.slice(0, Math.max(0, 256 - suffix.length))}${suffix}`;
}

function removeRangeFromClip(clip: ClipV1, range: TimeRange): ClipV1[] {
  const clipEndUs = clip.timelineStartUs + clip.timelineDurationUs;
  const removedDurationUs = range.endUs - range.startUs;

  if (clipEndUs <= range.startUs) return [clip];
  if (clip.timelineStartUs >= range.endUs) {
    return [{ ...clip, timelineStartUs: clip.timelineStartUs - removedDurationUs }];
  }

  const removalStartOffsetUs = Math.max(0, range.startUs - clip.timelineStartUs);
  const removalEndOffsetUs = Math.min(clip.timelineDurationUs, range.endUs - clip.timelineStartUs);
  const sourceRemovalStartUs = sourceOffsetAt(clip, removalStartOffsetUs);
  const sourceRemovalEndUs = sourceOffsetAt(clip, removalEndOffsetUs);
  const result: ClipV1[] = [];

  if (removalStartOffsetUs > 0) {
    if (sourceRemovalStartUs <= 0) {
      throw new RangeError(`Clip ${clip.id} cannot represent the left range boundary`);
    }
    result.push({
      ...clip,
      timelineDurationUs: removalStartOffsetUs,
      sourceDurationUs: sourceRemovalStartUs,
    });
  }

  if (removalEndOffsetUs < clip.timelineDurationUs) {
    const rightSourceDurationUs = clip.sourceDurationUs - sourceRemovalEndUs;
    if (rightSourceDurationUs <= 0) {
      throw new RangeError(`Clip ${clip.id} cannot represent the right range boundary`);
    }
    result.push({
      ...clip,
      id: removalStartOffsetUs > 0 ? rangeRightClipId(clip.id, range) : clip.id,
      timelineStartUs: range.startUs,
      timelineDurationUs: clip.timelineDurationUs - removalEndOffsetUs,
      sourceStartUs: clip.sourceStartUs + sourceRemovalEndUs,
      sourceDurationUs: rightSourceDurationUs,
    });
  }

  return result;
}

function validateRangeRemoval(
  variant: TimelineVariantV1,
  range: TimeRange,
  errors: string[],
): void {
  if (range.endUs > variant.durationUs) {
    errors.push(`Removal range ends after variant ${variant.id}`);
    return;
  }

  const occupiedIds = allClipIds(variant);
  const generatedIds = new Set<string>();
  for (const track of variant.tracks) {
    if (!track.rippleEnabled) continue;
    for (const clip of track.clips) {
      try {
        const pieces = removeRangeFromClip(clip, range);
        for (const piece of pieces) {
          if (piece.id === clip.id) continue;
          if (occupiedIds.has(piece.id) || generatedIds.has(piece.id)) {
            errors.push(`Range removal would create duplicate clip id ${piece.id}`);
          }
          generatedIds.add(piece.id);
        }
      } catch (error) {
        errors.push(error instanceof Error ? error.message : `Clip ${clip.id} cannot be removed`);
      }
    }
  }
}

function validateVariantCommand(
  snapshot: ProjectSnapshotV1,
  command: Exclude<EditCommandV1, { type: "create_variant" }>,
  errors: string[],
): void {
  const variant = snapshot.variants[command.variantId];
  if (variant === undefined) {
    errors.push(`Unknown variant ${command.variantId}`);
    return;
  }

  switch (command.type) {
    case "add_clip": {
      const track = findTrack(variant, command.trackId);
      if (track === undefined) {
        errors.push(`Unknown track ${command.trackId}`);
        return;
      }
      if (allClipIds(variant).has(command.clip.id)) {
        errors.push(`Clip id ${command.clip.id} already exists in variant ${variant.id}`);
      }
      validateClipForTrack(snapshot, track, command.clip, errors);
      return;
    }
    case "trim_clip": {
      const track = findTrack(variant, command.trackId);
      const clip = track === undefined ? undefined : findClip(track, command.clipId);
      if (track === undefined) errors.push(`Unknown track ${command.trackId}`);
      else if (clip === undefined) errors.push(`Unknown clip ${command.clipId}`);
      else {
        validateClipForTrack(
          snapshot,
          track,
          {
            ...clip,
            timelineStartUs: command.timelineStartUs,
            timelineDurationUs: command.timelineDurationUs,
            sourceStartUs: command.sourceStartUs,
            sourceDurationUs: command.sourceDurationUs,
          },
          errors,
        );
      }
      return;
    }
    case "split_clip": {
      const track = findTrack(variant, command.trackId);
      const clip = track === undefined ? undefined : findClip(track, command.clipId);
      if (track === undefined) errors.push(`Unknown track ${command.trackId}`);
      else if (clip === undefined) errors.push(`Unknown clip ${command.clipId}`);
      else {
        const clipEndUs = clip.timelineStartUs + clip.timelineDurationUs;
        if (command.splitAtUs <= clip.timelineStartUs || command.splitAtUs >= clipEndUs) {
          errors.push(`Split point must be inside clip ${clip.id}`);
        } else {
          const sourceOffsetUs = sourceOffsetAt(clip, command.splitAtUs - clip.timelineStartUs);
          if (sourceOffsetUs <= 0 || sourceOffsetUs >= clip.sourceDurationUs) {
            errors.push(`Split point cannot be represented in clip ${clip.id} source timing`);
          }
        }
      }
      if (allClipIds(variant).has(command.rightClipId)) {
        errors.push(`Clip id ${command.rightClipId} already exists in variant ${variant.id}`);
      }
      return;
    }
    case "move_clip":
    case "duplicate_clip": {
      const sourceTrack = findTrack(variant, command.sourceTrackId);
      const targetTrack = findTrack(variant, command.targetTrackId);
      const clip = sourceTrack === undefined ? undefined : findClip(sourceTrack, command.clipId);
      if (sourceTrack === undefined) errors.push(`Unknown source track ${command.sourceTrackId}`);
      if (targetTrack === undefined) errors.push(`Unknown target track ${command.targetTrackId}`);
      if (sourceTrack !== undefined && clip === undefined)
        errors.push(`Unknown clip ${command.clipId}`);
      if (targetTrack !== undefined && clip !== undefined) {
        validateClipForTrack(
          snapshot,
          targetTrack,
          { ...clip, timelineStartUs: command.timelineStartUs },
          errors,
        );
      }
      if (command.type === "duplicate_clip" && allClipIds(variant).has(command.duplicateClipId)) {
        errors.push(`Clip id ${command.duplicateClipId} already exists in variant ${variant.id}`);
      }
      if (safeEnd(command.timelineStartUs, clip?.timelineDurationUs ?? 1) === null) {
        errors.push("Moved clip has an unsafe timeline endpoint");
      }
      return;
    }
    case "delete_clip": {
      const track = findTrack(variant, command.trackId);
      if (track === undefined) errors.push(`Unknown track ${command.trackId}`);
      else if (findClip(track, command.clipId) === undefined)
        errors.push(`Unknown clip ${command.clipId}`);
      return;
    }
    case "update_caption": {
      const track = findTrack(variant, command.trackId);
      const clip = track === undefined ? undefined : findClip(track, command.clipId);
      if (track === undefined) errors.push(`Unknown track ${command.trackId}`);
      else if (track.kind !== "caption") errors.push(`Track ${track.id} is not a caption track`);
      if (track !== undefined && clip === undefined) errors.push(`Unknown clip ${command.clipId}`);
      else if (clip?.generatedContent?.type !== "caption") {
        errors.push(`Clip ${command.clipId} is not a generated caption`);
      }
      if (command.range.endUs > variant.durationUs) {
        errors.push(`Caption range ends after variant ${variant.id}`);
      }
      return;
    }
    case "remove_timeline_range":
      validateRangeRemoval(variant, command.range, errors);
      return;
    case "insert_timeline_gap":
      validateGapCommand(variant, command, errors);
      return;
    case "apply_layout_template": {
      const selectedIds = new Set(command.clipIds);
      if (selectedIds.size !== command.clipIds.length) {
        errors.push("Layout clip ids must be unique");
      }
      const transformIds = Object.keys(command.transforms);
      for (const clipId of command.clipIds) {
        const track = variant.tracks.find((candidate) => findClip(candidate, clipId) !== undefined);
        if (track === undefined) errors.push(`Unknown layout clip ${clipId}`);
        else if (track.kind === "audio")
          errors.push(`Audio clip ${clipId} cannot receive a visual layout`);
        if (command.transforms[clipId] === undefined)
          errors.push(`Missing transform for layout clip ${clipId}`);
      }
      for (const transformId of transformIds) {
        if (!selectedIds.has(transformId))
          errors.push(`Unexpected transform for clip ${transformId}`);
      }
      return;
    }
    case "set_caption_clips": {
      const track = findTrack(variant, command.trackId);
      if (track === undefined) {
        errors.push(`Unknown track ${command.trackId}`);
        return;
      }
      if (track.kind !== "caption") errors.push(`Track ${track.id} is not a caption track`);
      const otherIds = new Set(
        variant.tracks
          .filter((candidate) => candidate.id !== track.id)
          .flatMap((candidate) => candidate.clips.map((clip) => clip.id)),
      );
      const seen = new Set<string>();
      const sorted = [...command.clips].sort((a, b) => a.timelineStartUs - b.timelineStartUs);
      let previousEndUs = 0;
      for (const clip of sorted) {
        if (seen.has(clip.id) || otherIds.has(clip.id)) {
          errors.push(`Clip id ${clip.id} is not unique in variant ${variant.id}`);
        }
        seen.add(clip.id);
        if (clip.generatedContent?.type !== "caption" || clip.assetId !== null) {
          errors.push(`Clip ${clip.id} is not a generated caption`);
        }
        const endUs = safeEnd(clip.timelineStartUs, clip.timelineDurationUs);
        if (endUs === null || endUs > variant.durationUs) {
          errors.push(`Caption ${clip.id} ends after variant ${variant.id}`);
        }
        if (clip.timelineStartUs < previousEndUs) {
          errors.push(`Caption ${clip.id} overlaps the caption before it`);
        }
        previousEndUs = endUs ?? previousEndUs;
      }
      return;
    }
    case "add_track":
      if (findTrack(variant, command.track.id) !== undefined) {
        errors.push(`Track id ${command.track.id} already exists in variant ${variant.id}`);
      }
      return;
    case "set_reframe": {
      const track = variant.tracks.find(
        (candidate) => findClip(candidate, command.clipId) !== undefined,
      );
      const clip = track === undefined ? undefined : findClip(track, command.clipId);
      if (track === undefined || clip === undefined) {
        errors.push(`Unknown clip ${command.clipId}`);
        return;
      }
      if (track.kind !== "video" && track.kind !== "graphic") {
        errors.push(`Clip ${command.clipId} is not a visual clip`);
      }
      if (command.reframe !== null) {
        const sourceEnd = clip.sourceStartUs + clip.sourceDurationUs;
        let previousEnd = clip.sourceStartUs;
        for (const range of command.reframe.flaggedSourceRanges) {
          if (range.startUs < previousEnd || range.endUs > sourceEnd) {
            errors.push(
              `Flagged ranges of clip ${command.clipId} must be ordered and inside its source range`,
            );
            break;
          }
          previousEnd = range.endUs;
        }
      }
      return;
    }
    case "set_aspect_ratio":
    case "select_variant":
      return;
    case "set_clip_audio":
      validateClipAudioCommand(snapshot, variant, command, errors);
      return;
    case "set_clip_speed":
      validateClipSpeedCommand(snapshot, variant, command, errors);
      return;
    case "speed_up_timeline_ranges":
      validateSpeedUpCommand(snapshot, variant, command, errors);
      return;
    case "set_marker":
    case "remove_marker":
      validateMarkerCommand(variant, command, errors);
      return;
    case "set_ducking":
      validateDuckingCommand(variant, command, errors);
      return;
    case "set_clip_color":
      validateClipColorCommand(snapshot, variant, command, errors);
      return;
    case "set_clip_chroma_key":
      validateClipChromaKeyCommand(snapshot, variant, command, errors);
      return;
    case "set_clip_equation":
      validateClipEquationCommand(snapshot, variant, command, errors);
      return;
    case "update_blur":
      validateBlurCommand(variant, command, errors);
      return;
    case "update_zoom":
      validateZoomCommand(variant, command, errors);
      return;
    case "update_annotation":
      validateAnnotationCommand(variant, command, errors);
      return;
    case "insert_freeze_frame": {
      validateFreezeFrame(snapshot, variant, command, errors);
      const track = findTrack(variant, command.trackId);
      const clip = track === undefined ? undefined : findClip(track, command.clipId);
      if (track === undefined || clip === undefined) return;
      if (freezeSplitsClip(clip, command.atUs)) {
        validateVariantCommand(snapshot, splitForFreeze(command), errors);
      }
      validateClipForTrack(snapshot, track, command.frame, errors);
      return;
    }
    case "replace_clip_asset":
      validateReplaceAsset(snapshot, variant, command, errors);
      return;
    default:
      validateOverlayCommand(snapshot, variant, command, errors);
      return;
  }
}

export function validateEditCommand(
  snapshot: ProjectSnapshotV1,
  command: EditCommandV1,
): CommandValidationResult {
  const errors: string[] = [];
  if (command.type === "create_variant") {
    if (snapshot.variants[command.sourceVariantId] === undefined) {
      errors.push(`Unknown source variant ${command.sourceVariantId}`);
    }
    if (snapshot.variants[command.variantId] !== undefined) {
      errors.push(`Variant id ${command.variantId} already exists`);
    }
  } else {
    validateVariantCommand(snapshot, command, errors);
  }
  return errors.length === 0 ? VALID_RESULT : { valid: false, errors };
}

function recalculateDuration(variant: TimelineVariantV1): void {
  variant.durationUs = variant.tracks.reduce(
    (durationUs, track) =>
      track.clips.reduce(
        (trackDurationUs, clip) =>
          Math.max(trackDurationUs, clip.timelineStartUs + clip.timelineDurationUs),
        durationUs,
      ),
    0,
  );
}

/** Drops reframing of Clips that no longer exist, and the field when nothing is left. */
function pruneReframes(variant: TimelineVariantV1): void {
  if (variant.reframes === undefined) return;
  const ids = new Set(variant.tracks.flatMap((track) => track.clips.map((clip) => clip.id)));
  const kept = Object.entries(variant.reframes).filter(([clipId]) => ids.has(clipId));
  if (kept.length === 0) delete variant.reframes;
  else variant.reframes = Object.fromEntries(kept);
}

function mutableTrack(variant: TimelineVariantV1, trackId: string): TrackV1 {
  const track = findTrack(variant, trackId);
  if (track === undefined) throw new Error(`Validated track ${trackId} is missing`);
  return track;
}

function mutableClip(track: TrackV1, clipId: string): ClipV1 {
  const clip = findClip(track, clipId);
  if (clip === undefined) throw new Error(`Validated clip ${clipId} is missing`);
  return clip;
}

function cloneVariantForEdit(
  snapshot: ProjectSnapshotV1,
  variantId: string,
): { snapshot: ProjectSnapshotV1; variant: TimelineVariantV1 } {
  const variant = structuredClone(snapshot.variants[variantId]);
  if (variant === undefined) throw new Error(`Validated variant ${variantId} is missing`);
  return {
    snapshot: { ...snapshot, variants: { ...snapshot.variants, [variantId]: variant } },
    variant,
  };
}

function splitForFreeze(
  command: FreezeFrameCommand,
): Extract<EditCommandV1, { type: "split_clip" }> {
  return {
    type: "split_clip",
    variantId: command.variantId,
    trackId: command.trackId,
    clipId: command.clipId,
    splitAtUs: command.atUs,
    rightClipId: command.rightClipId,
  };
}

/** Splits the video (when the freeze is inside it), then makes room and adds the frame. */
function reduceFreezeFrame(
  snapshot: ProjectSnapshotV1,
  command: FreezeFrameCommand,
): ProjectSnapshotV1 {
  const clip = findClip(
    findTrack(snapshot.variants[command.variantId]!, command.trackId)!,
    command.clipId,
  )!;
  const split = freezeSplitsClip(clip, command.atUs)
    ? reduceEditCommand(snapshot, splitForFreeze(command))
    : snapshot;
  const cloned = cloneVariantForEdit(split, command.variantId);
  placeFreezeFrame(cloned.variant, command);
  recalculateDuration(cloned.variant);
  pruneClipFades(cloned.variant);
  pruneReframes(cloned.variant);
  pruneTransitions(cloned.variant, split.assets);
  return cloned.snapshot;
}

export function reduceEditCommand(
  snapshot: ProjectSnapshotV1,
  command: EditCommandV1,
): ProjectSnapshotV1 {
  const validation = validateEditCommand(snapshot, command);
  if (!validation.valid) throw new InvalidEditCommandError(validation.errors);

  if (command.type === "create_variant") {
    // Structural sharing: the new variant reuses the source's Track objects. Snapshots
    // are immutable and every later edit clones the variant it changes, so editing
    // either variant never touches the other.
    // Reframing was worked out for the source's canvas and Safe Zone, so it is not copied.
    const source = { ...snapshot.variants[command.sourceVariantId]! };
    delete source.reframes;
    const variant: TimelineVariantV1 = {
      ...source,
      id: command.variantId,
      derivedFromVariantId: source.id,
      name: command.name,
      aspectRatio: command.aspectRatio,
      safeZonePreset: safeZonePresetFor(command.aspectRatio),
    };
    return {
      ...snapshot,
      variants: { ...snapshot.variants, [variant.id]: variant },
      activeVariantId: variant.id,
    };
  }

  if (command.type === "select_variant") {
    return { ...snapshot, activeVariantId: command.variantId };
  }

  if (command.type === "insert_freeze_frame") return reduceFreezeFrame(snapshot, command);

  const cloned = cloneVariantForEdit(snapshot, command.variantId);
  const variant = cloned.variant;
  let result = cloned.snapshot;

  switch (command.type) {
    case "add_clip":
      mutableTrack(variant, command.trackId).clips.push(structuredClone(command.clip));
      break;
    case "trim_clip": {
      const clip = mutableClip(mutableTrack(variant, command.trackId), command.clipId);
      Object.assign(clip, {
        timelineStartUs: command.timelineStartUs,
        timelineDurationUs: command.timelineDurationUs,
        sourceStartUs: command.sourceStartUs,
        sourceDurationUs: command.sourceDurationUs,
      });
      break;
    }
    case "split_clip": {
      const track = mutableTrack(variant, command.trackId);
      const clip = mutableClip(track, command.clipId);
      const leftTimelineDurationUs = command.splitAtUs - clip.timelineStartUs;
      const leftSourceDurationUs = sourceOffsetAt(clip, leftTimelineDurationUs);
      const rightClip: ClipV1 = {
        ...clip,
        id: command.rightClipId,
        timelineStartUs: command.splitAtUs,
        timelineDurationUs: clip.timelineDurationUs - leftTimelineDurationUs,
        sourceStartUs: clip.sourceStartUs + leftSourceDurationUs,
        sourceDurationUs: clip.sourceDurationUs - leftSourceDurationUs,
      };
      clip.timelineDurationUs = leftTimelineDurationUs;
      clip.sourceDurationUs = leftSourceDurationUs;
      splitClipFades(clip, rightClip);
      track.clips.push(rightClip);
      // The Clip's end is now the right piece's end, so its outgoing Transition moves.
      if (track.transitions !== undefined) {
        track.transitions = track.transitions.map((transition) =>
          transition.fromClipId === clip.id
            ? { ...transition, fromClipId: rightClip.id }
            : transition,
        );
      }
      break;
    }
    case "move_clip": {
      const sourceTrack = mutableTrack(variant, command.sourceTrackId);
      const sourceIndex = sourceTrack.clips.findIndex((clip) => clip.id === command.clipId);
      const [clip] = sourceTrack.clips.splice(sourceIndex, 1);
      if (clip === undefined) throw new Error(`Validated clip ${command.clipId} is missing`);
      clip.timelineStartUs = command.timelineStartUs;
      mutableTrack(variant, command.targetTrackId).clips.push(clip);
      break;
    }
    case "duplicate_clip": {
      const source = mutableClip(mutableTrack(variant, command.sourceTrackId), command.clipId);
      mutableTrack(variant, command.targetTrackId).clips.push({
        ...structuredClone(source),
        id: command.duplicateClipId,
        timelineStartUs: command.timelineStartUs,
      });
      break;
    }
    case "delete_clip": {
      const track = mutableTrack(variant, command.trackId);
      track.clips = track.clips.filter((clip) => clip.id !== command.clipId);
      break;
    }
    case "update_caption": {
      const clip = mutableClip(mutableTrack(variant, command.trackId), command.clipId);
      const durationUs = command.range.endUs - command.range.startUs;
      clip.timelineStartUs = command.range.startUs;
      clip.timelineDurationUs = durationUs;
      clip.sourceStartUs = 0;
      clip.sourceDurationUs = durationUs;
      clip.generatedContent = { type: "caption", text: command.text, style: command.style };
      break;
    }
    case "insert_timeline_gap":
      reduceGapCommand(variant, command);
      break;
    case "remove_timeline_range":
      for (const track of variant.tracks) {
        if (track.rippleEnabled) {
          track.clips = track.clips.flatMap((clip) => removeRangeFromClip(clip, command.range));
        }
      }
      break;
    case "apply_layout_template": {
      const selectedIds = new Set(command.clipIds);
      for (const track of variant.tracks) {
        for (const clip of track.clips) {
          if (selectedIds.has(clip.id))
            clip.transform = structuredClone(command.transforms[clip.id]!);
        }
      }
      break;
    }
    case "set_caption_clips":
      mutableTrack(variant, command.trackId).clips = structuredClone(command.clips);
      break;
    case "add_track":
      variant.tracks.push({ ...structuredClone(command.track), clips: [] });
      break;
    case "set_reframe": {
      for (const track of variant.tracks) {
        const clip = findClip(track, command.clipId);
        if (clip !== undefined) clip.transform = structuredClone(command.transform);
      }
      const others = { ...variant.reframes };
      delete others[command.clipId];
      variant.reframes =
        command.reframe === null
          ? others
          : { ...others, [command.clipId]: structuredClone(command.reframe) };
      break;
    }
    case "set_aspect_ratio":
      variant.aspectRatio = command.aspectRatio;
      variant.safeZonePreset = safeZonePresetFor(command.aspectRatio);
      break;
    case "set_clip_audio":
      reduceClipAudioCommand(variant, command);
      break;
    case "set_clip_speed":
      reduceClipSpeedCommand(variant, command);
      break;
    case "speed_up_timeline_ranges":
      reduceSpeedUpCommand(result, variant, command);
      break;
    case "set_marker":
    case "remove_marker":
      reduceMarkerCommand(variant, command);
      break;
    case "set_ducking":
      reduceDuckingCommand(variant, command);
      break;
    case "set_clip_color":
      reduceClipColorCommand(variant, command);
      break;
    case "set_clip_chroma_key":
      reduceClipChromaKeyCommand(variant, command);
      break;
    case "set_clip_equation":
      reduceClipEquationCommand(variant, command);
      break;
    case "update_blur":
      reduceBlurCommand(variant, command);
      break;
    case "update_zoom":
      reduceZoomCommand(variant, command);
      break;
    case "update_annotation":
      reduceAnnotationCommand(variant, command);
      break;
    case "replace_clip_asset":
      result = reduceReplaceAsset(cloned.snapshot, variant, command);
      break;
    default:
      reduceOverlayCommand(snapshot, variant, command);
      break;
  }

  recalculateDuration(variant);
  pruneClipFades(variant);
  pruneReframes(variant);
  pruneTransitions(variant, snapshot.assets);
  return result;
}
