import type { EditCommandV1, TimelineVariantV1 } from "@opencut/contracts";

/* `update_zoom`: a Zoom clip's centre, scale, and ease. Timing is unchanged. */

export type ZoomCommand = Extract<EditCommandV1, { type: "update_zoom" }>;

function find(variant: TimelineVariantV1, command: ZoomCommand) {
  return variant.tracks
    .find((track) => track.id === command.trackId)
    ?.clips.find((clip) => clip.id === command.clipId);
}

export function validateZoomCommand(
  variant: TimelineVariantV1,
  command: ZoomCommand,
  errors: string[],
): void {
  if (!variant.tracks.some((track) => track.id === command.trackId)) {
    errors.push(`Unknown track ${command.trackId}`);
    return;
  }
  const clip = find(variant, command);
  if (clip === undefined) errors.push(`Unknown clip ${command.clipId}`);
  else if (clip.generatedContent?.type !== "zoom") errors.push(`Clip ${clip.id} is not a zoom`);
}

export function reduceZoomCommand(variant: TimelineVariantV1, command: ZoomCommand): void {
  const clip = find(variant, command);
  if (clip === undefined) throw new Error(`Validated clip ${command.clipId} is missing`);
  clip.generatedContent = {
    type: "zoom",
    center: { ...command.center },
    scale: command.scale,
    rampUs: command.rampUs,
  };
}
