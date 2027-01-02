import {
  MAX_CODE_LINES,
  MAX_STEP_LABEL,
  type EditCommandV1,
  type TimelineVariantV1,
} from "@opencut/contracts";

/*
 * `update_annotation`: an annotation's shape, points, colour, line, label and (for a code
 * callout) code. Timing is unchanged.
 */

export type AnnotationCommand = Extract<EditCommandV1, { type: "update_annotation" }>;

function find(variant: TimelineVariantV1, command: AnnotationCommand) {
  return variant.tracks
    .find((track) => track.id === command.trackId)
    ?.clips.find((clip) => clip.id === command.clipId);
}

/**
 * A step badge holds up to 3 characters (a shortcut's keys may be longer), and only a code
 * callout has code, up to MAX_CODE_LINES lines.
 */
export function annotationLabelError(
  clipId: string,
  content: {
    readonly shape: string;
    readonly label: string;
    readonly code?: { readonly text: string } | undefined;
    readonly card?:
      | { readonly kind: string; readonly items: readonly string[]; readonly answer: number | null }
      | undefined;
  },
): string | null {
  if ((content.shape === "card") !== (content.card !== undefined)) {
    return content.shape === "card"
      ? `Card ${clipId} has no text`
      : `Annotation ${clipId} is not a card, so it cannot have card text`;
  }
  if (content.card !== undefined) {
    const { kind, items, answer } = content.card;
    if (kind === "quiz" && (answer === null || answer >= items.length)) {
      return `Quiz ${clipId} needs its right answer among its answers`;
    }
    if (kind !== "quiz" && answer !== null) return `Only a quiz has a right answer`;
  }
  if (content.shape === "step" && content.label.length > MAX_STEP_LABEL) {
    return `Step badge ${clipId} may show up to ${String(MAX_STEP_LABEL)} characters`;
  }
  if (content.shape === "code" && content.code === undefined) {
    return `Code callout ${clipId} has no code`;
  }
  if (content.shape !== "code" && content.code !== undefined) {
    return `Annotation ${clipId} is not a code callout, so it cannot have code`;
  }
  if (content.code !== undefined && content.code.text.split(/\r?\n/).length > MAX_CODE_LINES) {
    return `Code callout ${clipId} may show up to ${String(MAX_CODE_LINES)} lines`;
  }
  return null;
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
    ...(command.code === undefined ? {} : { code: structuredClone(command.code) }),
    ...(command.card === undefined ? {} : { card: structuredClone(command.card) }),
  };
}
