import {
  MAX_CLIP_GAIN,
  type ClipV1,
  type EditCommandV1,
  type ProjectSnapshotV1,
  type TimelineVariantV1,
} from "@opencut/contracts";

/*
 * A Clip's sound: volume, mute, and fades (`set_clip_audio`), and the clean-up after
 * every edit that keeps fades inside their Clip when it is trimmed or split.
 */

export type ClipAudioCommand = Extract<EditCommandV1, { type: "set_clip_audio" }>;

/** True when the asset has sound a Clip can play. */
function hasSound(snapshot: ProjectSnapshotV1, clip: ClipV1): boolean {
  if (clip.assetId === null) return false;
  const asset = snapshot.assets[clip.assetId];
  return (
    asset !== undefined &&
    asset.kind !== "image" &&
    asset.probe.streams.some((stream) => stream.kind === "audio")
  );
}

export function validateClipAudioCommand(
  snapshot: ProjectSnapshotV1,
  variant: TimelineVariantV1,
  command: ClipAudioCommand,
  errors: string[],
): void {
  const track = variant.tracks.find((candidate) => candidate.id === command.trackId);
  const clip = track?.clips.find((candidate) => candidate.id === command.clipId);
  if (track === undefined) {
    errors.push(`Unknown track ${command.trackId}`);
    return;
  }
  if (clip === undefined) {
    errors.push(`Unknown clip ${command.clipId}`);
    return;
  }
  if (clip.gain === null || !hasSound(snapshot, clip)) {
    errors.push(`Clip ${clip.id} has no sound`);
    return;
  }
  if (!Number.isFinite(command.gain) || command.gain < 0 || command.gain > MAX_CLIP_GAIN) {
    errors.push("Volume must be between 0% and 400%");
  }
  if (command.fadeInUs + command.fadeOutUs > clip.timelineDurationUs) {
    errors.push("Fades must fit inside the Clip");
  }
}

export function reduceClipAudioCommand(
  variant: TimelineVariantV1,
  command: ClipAudioCommand,
): void {
  const clip = variant.tracks
    .find((track) => track.id === command.trackId)
    ?.clips.find((candidate) => candidate.id === command.clipId);
  if (clip === undefined) throw new Error(`Validated clip ${command.clipId} is missing`);
  clip.gain = command.gain;
  // Defaults are left out, so Clips that were never changed stay as they were.
  setOptional(clip, "muted", command.muted ? true : undefined);
  setOptional(clip, "fadeInUs", command.fadeInUs > 0 ? command.fadeInUs : undefined);
  setOptional(clip, "fadeOutUs", command.fadeOutUs > 0 ? command.fadeOutUs : undefined);
}

function setOptional<K extends "muted" | "fadeInUs" | "fadeOutUs">(
  clip: ClipV1,
  key: K,
  value: ClipV1[K] | undefined,
): void {
  if (value === undefined) delete clip[key];
  else clip[key] = value;
}

/**
 * After a split, the left piece keeps the fade in and the right piece the fade out: the
 * sound no longer fades at the new Cut.
 */
export function splitClipFades(left: ClipV1, right: ClipV1): void {
  delete left.fadeOutUs;
  delete right.fadeInUs;
}

/**
 * Shortens fades that no longer fit a trimmed Clip, keeping their proportions, so a fade
 * never reaches past its Clip.
 */
export function pruneClipFades(variant: TimelineVariantV1): void {
  for (const track of variant.tracks) {
    for (const clip of track.clips) {
      const fadeIn = clip.fadeInUs ?? 0;
      const fadeOut = clip.fadeOutUs ?? 0;
      if (fadeIn + fadeOut <= clip.timelineDurationUs) continue;
      const scale = clip.timelineDurationUs / (fadeIn + fadeOut);
      const nextIn = Math.floor(fadeIn * scale);
      const nextOut = Math.min(Math.floor(fadeOut * scale), clip.timelineDurationUs - nextIn);
      setOptional(clip, "fadeInUs", nextIn > 0 ? nextIn : undefined);
      setOptional(clip, "fadeOutUs", nextOut > 0 ? nextOut : undefined);
    }
  }
}
