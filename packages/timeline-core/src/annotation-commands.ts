import { MAX_STEP_LABEL, type EditCommandV1, type TimelineVariantV1 } from "@opencut/contracts";

/* `update_annotation`: an annotation's shape, points, colour, line and label. Timing is unchanged. */

export type AnnotationCommand = Extract<EditCommandV1, { type: "update_annotation" }>;

function find(variant: TimelineVariantV1, command: AnnotationCommand) {
  return variant.tracks
    .find((track) => track.id === command.trackId)
    ?.clips.find((clip) => clip.id === command.clipId);
}

/** A step badge holds up to 3 characters; a shortcut's keys may be longer. */
export function annotationLabelError(
  clipId: string,
  content: { readonly shape: string; readonly label: string },
): string | null {
  return content.shape === "step" && content.label.length > MAX_STEP_LABEL
    ? `Step badge ${clipId} may show up to ${String(MAX_STEP_LABEL)} characters`
    : null;
}

export function validateAnnotationCommand(
  variant: TimelineVariantV1,
  command: AnnotationCommand,
  errors: string[],
): void {
  if (!variant.tracks.some((track) => track.id === command.trackId)) {
    errors.push(`Unknown track ${command.trackId}`);
    return;
  }
  const clip = find(variant, command);
  if (clip === undefined) errors.push(`Unknown clip ${command.clipId}`);
  else if (clip.generatedContent?.type !== "annotation")
    errors.push(`Clip ${clip.id} is not an annotation`);
  const labelError = annotationLabelError(command.clipId, command);
  if (labelError !== null) errors.push(labelError);
}

export function reduceAnnotationCommand(
  variant: TimelineVariantV1,
  command: AnnotationCommand,
): void {
  const clip = find(variant, command);
  if (clip === undefined) throw new Error(`Validated clip ${command.clipId} is missing`);
  clip.generatedContent = {
    type: "annotation",
    shape: command.shape,
    x1: command.x1,
    y1: command.y1,
    x2: command.x2,
    y2: command.y2,
    color: command.color,
    strokeWidthPx: command.strokeWidthPx,
    label: command.label,
  };
}
