import type { TimelineVariantV1 } from "@opencut/contracts";

/*
 * Pure Timeline geometry: zoom levels, time and pixel conversion, and snapping. Time is
 * integer microseconds everywhere; pixels are only used for display and pointer input.
 */

export const US_PER_SECOND = 1_000_000;

/** Zoom levels in pixels per second, from widest view to closest. */
export const ZOOM_LEVELS_PX_PER_SECOND = [10, 20, 40, 80, 160, 320, 640] as const;
export const DEFAULT_ZOOM_INDEX = 3;

/** Snap when a dragged edge is within this many pixels of a snap point. */
export const SNAP_THRESHOLD_PX = 8;

/** Keyboard nudges move by one frame at 30 fps, or by one second with Shift. */
export const NUDGE_US = 33_333;
export const LARGE_NUDGE_US = US_PER_SECOND;

/** Extra scrollable space after the last Clip, so Clips can be dragged later. */
export const TIMELINE_TAIL_US = 10 * US_PER_SECOND;

export function clampZoomIndex(index: number): number {
  return Math.min(Math.max(0, Math.round(index)), ZOOM_LEVELS_PX_PER_SECOND.length - 1);
}

export function pxPerSecondAt(zoomIndex: number): number {
  return ZOOM_LEVELS_PX_PER_SECOND[clampZoomIndex(zoomIndex)] ?? 80;
}

export function usToPx(timeUs: number, pxPerSecond: number): number {
  return (timeUs * pxPerSecond) / US_PER_SECOND;
}

/** Converts a pixel offset to integer microseconds. Negative offsets are allowed. */
export function pxToUs(px: number, pxPerSecond: number): number {
  return Math.round((px * US_PER_SECOND) / pxPerSecond);
}

/** Width of the scrollable Timeline area for a variant. */
export function timelineWidthPx(durationUs: number, pxPerSecond: number): number {
  return Math.ceil(usToPx(durationUs + TIMELINE_TAIL_US, pxPerSecond));
}

/** Track display order: canonical `order`, then ID, matching composition order. */
export function orderedTracks(variant: TimelineVariantV1): TimelineVariantV1["tracks"] {
  return [...variant.tracks].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

/**
 * Snap points for a drag: Timeline start, playhead, and every Clip edge except those of
 * the Clips being dragged.
 */
export function snapPoints(
  variant: TimelineVariantV1,
  playheadUs: number,
  excludeClipIds: ReadonlySet<string> = new Set(),
): number[] {
  const points = new Set<number>([0, playheadUs]);
  for (const track of variant.tracks) {
    for (const clip of track.clips) {
      if (excludeClipIds.has(clip.id)) continue;
      points.add(clip.timelineStartUs);
      points.add(clip.timelineStartUs + clip.timelineDurationUs);
    }
  }
  return [...points].sort((a, b) => a - b);
}

export interface SnapResult {
  readonly timeUs: number;
  /** The point snapped to, or null when no point was close enough. */
  readonly snappedTo: number | null;
}

/** Snaps `timeUs` to the nearest point within `thresholdUs`. */
export function snapTime(
  timeUs: number,
  points: readonly number[],
  thresholdUs: number,
): SnapResult {
  let best: number | null = null;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const point of points) {
    const distance = Math.abs(point - timeUs);
    if (distance <= thresholdUs && distance < bestDistance) {
      best = point;
      bestDistance = distance;
    }
  }
  return best === null ? { timeUs, snappedTo: null } : { timeUs: best, snappedTo: best };
}

/**
 * Snaps a moved interval by whichever edge is closer to a snap point, keeping its
 * duration. Returns the new start time.
 */
export function snapInterval(
  startUs: number,
  durationUs: number,
  points: readonly number[],
  thresholdUs: number,
): SnapResult {
  const byStart = snapTime(startUs, points, thresholdUs);
  const byEnd = snapTime(startUs + durationUs, points, thresholdUs);
  const startDistance =
    byStart.snappedTo === null ? Number.POSITIVE_INFINITY : Math.abs(byStart.timeUs - startUs);
  const endDistance =
    byEnd.snappedTo === null
      ? Number.POSITIVE_INFINITY
      : Math.abs(byEnd.timeUs - (startUs + durationUs));
  if (startDistance === Number.POSITIVE_INFINITY && endDistance === Number.POSITIVE_INFINITY) {
    return { timeUs: startUs, snappedTo: null };
  }
  return startDistance <= endDistance
    ? byStart
    : { timeUs: byEnd.timeUs - durationUs, snappedTo: byEnd.snappedTo };
}
