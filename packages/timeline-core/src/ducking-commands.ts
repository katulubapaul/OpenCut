import type { EditCommandV1, TimelineVariantV1 } from "@opencut/contracts";

/* `set_ducking`: which audio Tracks hold music, and how far it is lowered under speech. */

export type DuckingCommand = Extract<EditCommandV1, { type: "set_ducking" }>;

export function validateDuckingCommand(
  variant: TimelineVariantV1,
  command: DuckingCommand,
  errors: string[],
): void {
  if (command.ducking === null) return;
  const ids = command.ducking.musicTrackIds;
  if (new Set(ids).size !== ids.length) errors.push("Each music track is listed once");
  for (const id of ids) {
    const track = variant.tracks.find((candidate) => candidate.id === id);
    if (track === undefined) errors.push(`Unknown track ${id}`);
    else if (track.kind !== "audio") errors.push(`Track ${id} is not an audio track`);
  }
}

export function reduceDuckingCommand(variant: TimelineVariantV1, command: DuckingCommand): void {
  if (command.ducking === null) delete variant.ducking;
  else variant.ducking = structuredClone(command.ducking);
}
