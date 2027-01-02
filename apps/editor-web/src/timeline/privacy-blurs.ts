import type {
  CanvasRegion,
  ClipV1,
  EditCommandV1,
  PrivacyFindingV1,
  ProjectSnapshotV1,
  TimeRange,
} from "@opencut/contracts";
import { CANVAS_SIZES } from "@opencut/contracts";
import { placeLayer } from "@opencut/preview-engine";
import { reduceEditCommand } from "@opencut/timeline-core";

import type { ClipRef } from "../store/editor-store.js";
import { activeVariantOf, locateClip, MIN_CLIP_DURATION_US } from "./timeline-edits.js";
import { orderedTracks } from "./timeline-geometry.js";

/*
 * Turning what the privacy scan found (source time, regions of the video frame) into
 * blur clips over a video clip: each finding's time where the clip shows it, and its
 * region where the clip puts that part of the frame on the canvas (its crop, size and
 * position).
 */

/** Where a finding shows on the Timeline, and on the canvas, in this clip. */
export interface PlacedFinding {
  readonly finding: PrivacyFindingV1;
  readonly range: TimeRange;
  readonly region: CanvasRegion;
}

/** Blur strength for text: enough that no letter can be made out. */
export const PRIVACY_BLUR_PX = 20;

export function placeFindings(
  snapshot: ProjectSnapshotV1,
  ref: ClipRef,
  findings: readonly PrivacyFindingV1[],
): PlacedFinding[] {
  const variant = activeVariantOf(snapshot);
  const clip = locateClip(variant, ref)?.clip;
  const asset = clip?.assetId == null ? undefined : snapshot.assets[clip.assetId];
  const stream = asset?.probe.streams.find((item) => item.kind === "video" && item.width !== null);
  if (
    variant === undefined ||
    clip === undefined ||
    stream?.width == null ||
    stream.height == null
  ) {
    return [];
  }
  const canvas = CANVAS_SIZES[variant.aspectRatio];
  const placement = placeLayer(stream.width, stream.height, canvas, clip.transform);
  if (placement === null) return [];
  const t = clip.transform;
  const cropLeft = t?.cropLeft ?? 0;
  const cropTop = t?.cropTop ?? 0;
  const keepX = 1 - cropLeft - (t?.cropRight ?? 0);
  const keepY = 1 - cropTop - (t?.cropBottom ?? 0);
  const left = placement.centerX - placement.width / 2;
  const top = placement.centerY - placement.height / 2;
  const timelineAt = (sourceUs: number) =>
    clip.timelineStartUs +
    Math.round(((sourceUs - clip.sourceStartUs) * clip.timelineDurationUs) / clip.sourceDurationUs);
  const sourceEnd = clip.sourceStartUs + clip.sourceDurationUs;
  const placed: PlacedFinding[] = [];
  for (const finding of findings) {
    const from = Math.max(finding.startUs, clip.sourceStartUs);
    const to = Math.min(finding.endUs, sourceEnd);
    if (to <= from) continue;
    // The part of the region the crop keeps, as fractions of the kept frame.
    const fx0 = Math.max(0, (finding.region.x - cropLeft) / keepX);
    const fy0 = Math.max(0, (finding.region.y - cropTop) / keepY);
    const fx1 = Math.min(1, (finding.region.x + finding.region.width - cropLeft) / keepX);
    const fy1 = Math.min(1, (finding.region.y + finding.region.height - cropTop) / keepY);
    if (fx1 <= fx0 || fy1 <= fy0) continue;
    const x = (left + fx0 * placement.width) / canvas.width;
    const y = (top + fy0 * placement.height) / canvas.height;
    const width = Math.max(0.01, ((fx1 - fx0) * placement.width) / canvas.width);
    const height = Math.max(0.01, ((fy1 - fy0) * placement.height) / canvas.height);
    if (x >= 1 || y >= 1 || x + width <= 0 || y + height <= 0) continue;
    const startUs = timelineAt(from);
    const endUs = Math.max(startUs + MIN_CLIP_DURATION_US, timelineAt(to));
    const round = (value: number) => Math.round(value * 10_000) / 10_000;
    placed.push({
      finding,
      range: { startUs, endUs },
      region: {
        x: round(Math.min(1, Math.max(-1, x))),
        y: round(Math.min(1, Math.max(-1, y))),
        width: round(Math.min(2, width)),
        height: round(Math.min(2, height)),
      },
    });
  }
  return placed;
}

/**
 * A blur on the lowest graphics Track above the video that is free for its whole time,
 * or on a new one at the top, so blurs that overlap in time stay apart and can each be
 * selected.
 */
function placeBlur(
  snapshot: ProjectSnapshotV1,
  clip: ClipV1,
  newTrackId: string,
): { commands: EditCommandV1[]; trackId: string } | null {
  const variant = activeVariantOf(snapshot);
  if (variant === undefined) return null;
  const tracks = orderedTracks(variant);
  const lastVideo = tracks.reduce(
    (found, track, index) => (track.kind === "video" ? index : found),
    -1,
  );
  const endUs = clip.timelineStartUs + clip.timelineDurationUs;
  const free = tracks
    .slice(lastVideo + 1)
    .find(
      (track) =>
        track.kind === "graphic" &&
        track.clips.every(
          (other) =>
            other.timelineStartUs >= endUs ||
            other.timelineStartUs + other.timelineDurationUs <= clip.timelineStartUs,
        ),
    );
  if (free !== undefined) {
    return {
      trackId: free.id,
      commands: [{ type: "add_clip", variantId: variant.id, trackId: free.id, clip }],
    };
  }
  const order = variant.tracks.reduce((highest, track) => Math.max(highest, track.order), -1) + 1;
  return {
    trackId: newTrackId,
    commands: [
      {
        type: "add_track",
        variantId: variant.id,
        track: { id: newTrackId, kind: "graphic", order, rippleEnabled: false },
      },
      { type: "add_clip", variantId: variant.id, trackId: newTrackId, clip },
    ],
  };
}

/** Blur clips for the chosen findings, each on a graphics track above the video with room. */
export function buildPrivacyBlurs(
  snapshot: ProjectSnapshotV1,
  placed: readonly PlacedFinding[],
  newId: () => string,
): { commands: EditCommandV1[]; clips: ClipRef[] } {
  let draft = snapshot;
  const commands: EditCommandV1[] = [];
  const clips: ClipRef[] = [];
  for (const item of placed) {
    const durationUs = item.range.endUs - item.range.startUs;
    const clip: ClipV1 = {
      id: newId(),
      assetId: null,
      timelineStartUs: item.range.startUs,
      timelineDurationUs: durationUs,
      sourceStartUs: 0,
      sourceDurationUs: durationUs,
      transform: null,
      gain: null,
      generatedContent: {
        type: "blur",
        shape: "rectangle",
        region: item.region,
        strengthPx: PRIVACY_BLUR_PX,
      },
    };
    const result = placeBlur(draft, clip, newId());
    if (result === null) continue;
    for (const command of result.commands) draft = reduceEditCommand(draft, command);
    commands.push(...result.commands);
    clips.push({ trackId: result.trackId, clipId: clip.id });
  }
  return { commands, clips };
}
