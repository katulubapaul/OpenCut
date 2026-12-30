import {
  MAX_FREEZE_FRAME_US,
  MIN_FREEZE_FRAME_US,
  type EditCommandV1,
  type ProjectSnapshotV1,
  type TimelineVariantV1,
} from "@opencut/contracts";

/*
 * Freeze frames (`insert_freeze_frame`). The held frame is a picture saved from the video
 * (so the Preview and export show it like any picture). The video Clip is split where
 * the frame is held, the Clips from there on move later by the freeze's length, and the
 * picture fills the gap. Only the video's own Track moves; its sound stops during the
 * freeze, as the video is paused.
 */

export type FreezeFrameCommand = Extract<EditCommandV1, { type: "insert_freeze_frame" }>;

/** True when the freeze falls inside the Clip, so the Clip is split first. */
export function freezeSplitsClip(
  clip: { readonly timelineStartUs: number; readonly timelineDurationUs: number },
  atUs: number,
): boolean {
  return atUs > clip.timelineStartUs && atUs < clip.timelineStartUs + clip.timelineDurationUs;
}

/** Checks of the command that the split and the added Clip do not already make. */
export function validateFreezeFrame(
  snapshot: ProjectSnapshotV1,
  variant: TimelineVariantV1,
  command: FreezeFrameCommand,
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
  const source = clip.assetId === null ? undefined : snapshot.assets[clip.assetId];
  if (track.kind !== "video" || source?.kind !== "video") {
    errors.push(`Clip ${clip.id} is not a video clip on a video track`);
  }
  const endUs = clip.timelineStartUs + clip.timelineDurationUs;
  if (command.atUs < clip.timelineStartUs || command.atUs >= endUs) {
    errors.push(`The freeze frame must be held inside clip ${clip.id}`);
  }
  const { frame } = command;
  const picture = frame.assetId === null ? undefined : snapshot.assets[frame.assetId];
  if (picture?.kind !== "image") errors.push("The freeze frame must show a picture");
  if (frame.timelineStartUs !== command.atUs) {
    errors.push("The freeze frame must start where the frame is held");
  }
  if (
    frame.timelineDurationUs < MIN_FREEZE_FRAME_US ||
    frame.timelineDurationUs > MAX_FREEZE_FRAME_US
  ) {
    errors.push("A freeze frame lasts from 0.1 to 5 seconds");
  }
  if (frame.gain !== null || frame.generatedContent !== null) {
    errors.push("A freeze frame is a picture without sound or text");
  }
  const ids = new Set(variant.tracks.flatMap((item) => item.clips.map((other) => other.id)));
  if (ids.has(frame.id)) errors.push(`Clip id ${frame.id} already exists in variant ${variant.id}`);
  if (frame.id === command.rightClipId) {
    errors.push("The freeze frame and the split piece need different ids");
  }
}

/** Moves the Track's Clips from `atUs` on later by the freeze, then adds the frame. */
export function placeFreezeFrame(variant: TimelineVariantV1, command: FreezeFrameCommand): void {
  const track = variant.tracks.find((candidate) => candidate.id === command.trackId);
  if (track === undefined) throw new Error(`Validated track ${command.trackId} is missing`);
  for (const clip of track.clips) {
    if (clip.timelineStartUs >= command.atUs) {
      clip.timelineStartUs += command.frame.timelineDurationUs;
    }
  }
  track.clips.push(structuredClone(command.frame));
}
