import type { EditCommandV1, TimelineVariantV1 } from "@opencut/contracts";

/* `update_blur`: a Blur clip's shape, region, and strength. Timing is unchanged. */

export type BlurCommand = Extract<EditCommandV1, { type: "update_blur" }>;

function find(variant: TimelineVariantV1, command: BlurCommand) {
  return variant.tracks
    .find((track) => track.id === command.trackId)
    ?.clips.find((clip) => clip.id === command.clipId);
}

export function validateBlurCommand(
  variant: TimelineVariantV1,
  command: BlurCommand,
  errors: string[],
): void {
  if (!variant.tracks.some((track) => track.id === command.trackId)) {
    errors.push(`Unknown track ${command.trackId}`);
    return;
  }
  const clip = find(variant, command);
  if (clip === undefined) errors.push(`Unknown clip ${command.clipId}`);
  else if (clip.generatedContent?.type !== "blur") errors.push(`Clip ${clip.id} is not a blur`);
}

export function reduceBlurCommand(variant: TimelineVariantV1, command: BlurCommand): void {
  const clip = find(variant, command);
  if (clip === undefined) throw new Error(`Validated clip ${command.clipId} is missing`);
  clip.generatedContent = {
    type: "blur",
    shape: command.shape,
    region: { ...command.region },
    strengthPx: command.strengthPx,
  };
}
