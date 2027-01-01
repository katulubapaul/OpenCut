import type { EditCommandV1, ProjectSnapshotV1, TimelineVariantV1 } from "@opencut/contracts";

/*
 * `replace_clip_asset`: every Clip of a variant that plays one file plays another with
 * the same timing, as after making a copy of the file with cleaned-up sound. Undo brings
 * back the original. The new file must be the same kind and at least as long as each
 * Clip's source range.
 */

export type ReplaceAssetCommand = Extract<EditCommandV1, { type: "replace_clip_asset" }>;

export function validateReplaceAsset(
  snapshot: ProjectSnapshotV1,
  variant: TimelineVariantV1,
  command: ReplaceAssetCommand,
  errors: string[],
): void {
  const from = snapshot.assets[command.fromAssetId];
  const to = snapshot.assets[command.toAssetId];
  if (from === undefined) errors.push(`Unknown asset ${command.fromAssetId}`);
  if (to === undefined) errors.push(`Unknown asset ${command.toAssetId}`);
  if (from === undefined || to === undefined) return;
  if (from.id === to.id) errors.push("The file would replace itself");
  if (from.kind !== to.kind) errors.push(`A ${from.kind} cannot be replaced by a ${to.kind}`);
  if (to.availability !== "available") errors.push(`Asset ${to.id} is not available`);
  const clips = variant.tracks
    .flatMap((track) => track.clips)
    .filter((clip) => clip.assetId === from.id);
  if (clips.length === 0) errors.push(`No clip in this version plays asset ${from.id}`);
  for (const clip of clips) {
    if (
      to.kind !== "image" &&
      clip.sourceStartUs + clip.sourceDurationUs > to.probe.durationUs + 1_000
    ) {
      errors.push(`Clip ${clip.id} source range exceeds asset ${to.id}`);
    }
  }
}

export function reduceReplaceAsset(
  snapshot: ProjectSnapshotV1,
  variant: TimelineVariantV1,
  command: ReplaceAssetCommand,
): ProjectSnapshotV1 {
  for (const track of variant.tracks) {
    for (const clip of track.clips) {
      if (clip.assetId === command.fromAssetId) clip.assetId = command.toAssetId;
    }
  }
  const transcripts = Object.values(snapshot.transcripts);
  if (transcripts.some((transcript) => transcript.assetId === command.toAssetId)) return snapshot;
  // The copy has the same timing, so the words of the original still line up.
  const copies = Object.fromEntries(
    transcripts
      .filter((transcript) => transcript.assetId === command.fromAssetId)
      .map((transcript) => {
        const id = `${transcript.id}~${command.toAssetId}`.slice(0, 256);
        return [id, { ...structuredClone(transcript), id, assetId: command.toAssetId }];
      }),
  );
  return { ...snapshot, transcripts: { ...snapshot.transcripts, ...copies } };
}
