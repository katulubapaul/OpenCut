import { clipSpeed, type ClipV1, type ProjectSnapshotV1 } from "@opencut/contracts";

/* How a Clip's sound is described in the editor. */

/** True when the Clip plays sound: a video or audio file that has an audio stream. */
export function clipHasSound(snapshot: ProjectSnapshotV1, clip: ClipV1): boolean {
  if (clip.gain === null || clip.assetId === null) return false;
  const asset = snapshot.assets[clip.assetId];
  return (
    asset !== undefined &&
    asset.kind !== "image" &&
    asset.probe.streams.some((stream) => stream.kind === "audio")
  );
}

/** ", muted", ", volume 50%", ", fades in" and so on, for a Clip's spoken label. */
export function describeClipAudio(clip: ClipV1): string {
  if (clip.gain === null) return "";
  const parts = [
    clip.muted === true ? "muted" : null,
    clip.muted !== true && Math.round(clip.gain * 100) !== 100
      ? `volume ${String(Math.round(clip.gain * 100))}%`
      : null,
    (clip.fadeInUs ?? 0) > 0 ? "fades in" : null,
    (clip.fadeOutUs ?? 0) > 0 ? "fades out" : null,
  ].filter((part) => part !== null);
  return parts.length === 0 ? "" : `, ${parts.join(", ")}`;
}

/** ", speed 200%" for a Clip not at normal speed, for its spoken label. */
export function describeClipSpeed(snapshot: ProjectSnapshotV1, clip: ClipV1): string {
  const asset = clip.assetId === null ? undefined : snapshot.assets[clip.assetId];
  if (asset?.kind !== "video" && asset?.kind !== "audio") return "";
  const percent = Math.round(clipSpeed(clip) * 100);
  return percent === 100 ? "" : `, speed ${String(percent)}%`;
}
