import {
  MAX_CLIP_SPEED,
  MIN_CLIP_SPEED,
  timelineDurationAtSpeed,
  type ClipV1,
  type EditCommandV1,
  type ProjectSnapshotV1,
  type TimelineVariantV1,
  type TrackV1,
} from "@opencut/contracts";

/*
 * Clip speed (`set_clip_speed`). A Clip keeps its source range and its start; its
 * Timeline length becomes the source length divided by the speed. With ripple, the
 * Clips after it on the same Track move by the change, so nothing is covered and no gap
 * opens. Speed applies to video and audio Clips; pictures and text have no speed.
 */

export type ClipSpeedCommand = Extract<EditCommandV1, { type: "set_clip_speed" }>;

const endOf = (clip: Pick<ClipV1, "timelineStartUs" | "timelineDurationUs">) =>
  clip.timelineStartUs + clip.timelineDurationUs;

function find(variant: TimelineVariantV1, command: ClipSpeedCommand) {
  const track = variant.tracks.find((candidate) => candidate.id === command.trackId);
  const clip = track?.clips.find((candidate) => candidate.id === command.clipId);
  return { track, clip };
}

/** Clips on the Track that start at or after the Clip's end, which ripple moves. */
function later(track: TrackV1, clip: ClipV1): ClipV1[] {
  return track.clips.filter(
    (other) => other.id !== clip.id && other.timelineStartUs >= endOf(clip),
  );
}

export function validateClipSpeedCommand(
  snapshot: ProjectSnapshotV1,
  variant: TimelineVariantV1,
  command: ClipSpeedCommand,
  errors: string[],
): void {
  const { track, clip } = find(variant, command);
  if (track === undefined) {
    errors.push(`Unknown track ${command.trackId}`);
    return;
  }
  if (clip === undefined) {
    errors.push(`Unknown clip ${command.clipId}`);
    return;
  }
  const asset = clip.assetId === null ? undefined : snapshot.assets[clip.assetId];
  if (asset === undefined || (asset.kind !== "video" && asset.kind !== "audio")) {
    errors.push(`Clip ${clip.id} is not a video or audio clip, so it has no speed`);
    return;
  }
  if (!(command.speed >= MIN_CLIP_SPEED && command.speed <= MAX_CLIP_SPEED)) {
    errors.push("Speed must be between 25% and 400%");
    return;
  }
  const newEndUs =
    clip.timelineStartUs + timelineDurationAtSpeed(clip.sourceDurationUs, command.speed);
  if (!Number.isSafeInteger(newEndUs)) {
    errors.push(`Clip ${clip.id} would end too late`);
    return;
  }
  if (!command.ripple) {
    const next = later(track, clip).reduce<number | null>(
      (earliest, other) =>
        earliest === null ? other.timelineStartUs : Math.min(earliest, other.timelineStartUs),
      null,
    );
    if (next !== null && newEndUs > next) {
      errors.push(`At this speed, clip ${clip.id} would cover the clip after it`);
    }
  }
}

export function reduceClipSpeedCommand(
  variant: TimelineVariantV1,
  command: ClipSpeedCommand,
): void {
  const { track, clip } = find(variant, command);
  if (track === undefined || clip === undefined) {
    throw new Error(`Validated clip ${command.clipId} is missing`);
  }
  const moved = command.ripple ? later(track, clip) : [];
  const oldEndUs = endOf(clip);
  clip.timelineDurationUs = timelineDurationAtSpeed(clip.sourceDurationUs, command.speed);
  const deltaUs = endOf(clip) - oldEndUs;
  for (const other of moved) other.timelineStartUs = Math.max(0, other.timelineStartUs + deltaUs);
}
