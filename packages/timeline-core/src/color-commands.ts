import {
  isNeutralColor,
  keyColorStrength,
  MIN_KEY_COLOR_STRENGTH,
  type EditCommandV1,
  type ProjectSnapshotV1,
  type TimelineVariantV1,
} from "@opencut/contracts";

/* `set_clip_color`: a video or picture Clip's colour correction. */

export type ClipColorCommand = Extract<EditCommandV1, { type: "set_clip_color" }>;

function find(variant: TimelineVariantV1, command: ClipColorCommand) {
  return variant.tracks
    .find((track) => track.id === command.trackId)
    ?.clips.find((clip) => clip.id === command.clipId);
}

export function validateClipColorCommand(
  snapshot: ProjectSnapshotV1,
  variant: TimelineVariantV1,
  command: ClipColorCommand,
  errors: string[],
): void {
  if (!variant.tracks.some((track) => track.id === command.trackId)) {
    errors.push(`Unknown track ${command.trackId}`);
    return;
  }
  const clip = find(variant, command);
  if (clip === undefined) {
    errors.push(`Unknown clip ${command.clipId}`);
    return;
  }
  if (command.color !== null) {
    const values = Object.values(command.color);
    if (!values.every((value) => Number.isFinite(value) && value >= -100 && value <= 100)) {
      errors.push("Colour settings run from -100 to 100");
    }
  }
  const asset = clip.assetId === null ? undefined : snapshot.assets[clip.assetId];
  if (asset?.kind !== "video" && asset?.kind !== "image") {
    errors.push(`Clip ${clip.id} is not a video or picture, so it has no colours to correct`);
  }
}

export function reduceClipColorCommand(
  variant: TimelineVariantV1,
  command: ClipColorCommand,
): void {
  const clip = find(variant, command);
  if (clip === undefined) throw new Error(`Validated clip ${command.clipId} is missing`);
  // Neutral settings are left out, so a reset clip is as it was before.
  if (command.color === null || isNeutralColor(command.color)) delete clip.color;
  else clip.color = { ...command.color };
}

/* `set_clip_chroma_key`: green screen on a video or picture Clip. */

export type ClipChromaKeyCommand = Extract<EditCommandV1, { type: "set_clip_chroma_key" }>;

export function validateClipChromaKeyCommand(
  snapshot: ProjectSnapshotV1,
  variant: TimelineVariantV1,
  command: ClipChromaKeyCommand,
  errors: string[],
): void {
  const clip = variant.tracks
    .find((track) => track.id === command.trackId)
    ?.clips.find((item) => item.id === command.clipId);
  if (clip === undefined) {
    errors.push(`Unknown clip ${command.clipId}`);
    return;
  }
  const asset = clip.assetId === null ? undefined : snapshot.assets[clip.assetId];
  if (asset?.kind !== "video" && asset?.kind !== "image") {
    errors.push(`Clip ${clip.id} is not a video or picture, so it has no backdrop to remove`);
  }
  if (
    command.chromaKey !== null &&
    keyColorStrength(command.chromaKey.color) < MIN_KEY_COLOR_STRENGTH
  ) {
    errors.push("The backdrop colour is too close to grey: choose a clear green or blue");
  }
}

export function reduceClipChromaKeyCommand(
  variant: TimelineVariantV1,
  command: ClipChromaKeyCommand,
): void {
  const clip = variant.tracks
    .find((track) => track.id === command.trackId)
    ?.clips.find((item) => item.id === command.clipId);
  if (clip === undefined) throw new Error(`Validated clip ${command.clipId} is missing`);
  if (command.chromaKey === null) delete clip.chromaKey;
  else clip.chromaKey = { ...command.chromaKey };
}

/* `set_clip_equation`: an equation Clip shows the picture of its edited LaTeX. */

export type ClipEquationCommand = Extract<EditCommandV1, { type: "set_clip_equation" }>;

export function validateClipEquationCommand(
  snapshot: ProjectSnapshotV1,
  variant: TimelineVariantV1,
  command: ClipEquationCommand,
  errors: string[],
): void {
  const clip = variant.tracks
    .find((track) => track.id === command.trackId)
    ?.clips.find((item) => item.id === command.clipId);
  if (clip === undefined) {
    errors.push(`Unknown clip ${command.clipId}`);
    return;
  }
  if (clip.equation === undefined) errors.push(`Clip ${clip.id} is not an equation`);
  const asset = snapshot.assets[command.assetId];
  if (asset?.kind !== "image" || asset.availability !== "available") {
    errors.push(`Asset ${command.assetId} is not an available picture`);
  }
}

export function reduceClipEquationCommand(
  variant: TimelineVariantV1,
  command: ClipEquationCommand,
): void {
  const clip = variant.tracks
    .find((track) => track.id === command.trackId)
    ?.clips.find((item) => item.id === command.clipId);
  if (clip === undefined) throw new Error(`Validated clip ${command.clipId} is missing`);
  clip.assetId = command.assetId;
  clip.equation = { ...command.equation };
}
