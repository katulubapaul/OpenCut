import type {
  ClipReframeV1,
  ClipV1,
  EditCommandV1,
  FlaggedRange,
  SourcePoint,
  TimelineVariantV1,
  TimeRange,
} from "@opencut/contracts";

import { CANVAS_SIZES, cropToAspect } from "./layout-templates.js";
import { insideRect, SAFE_ZONES } from "./safe-zones.js";

/*
 * Automatic reframing (Requirement 6.6).
 *
 * Given where the designated subject is in the source picture over time, reframing
 * moves the Clip's crop window so the subject stays in frame, keeping the window's size.
 * When the Clip is not cropped yet and a wider source is shown on a narrower canvas,
 * reframing first crops it to fill the canvas. The crop is one setting for the whole
 * Clip, centered on the subject's typical (median) position.
 *
 * Every tracking sample is then checked: the source time from one sample to the next is
 * flagged `subject_lost` when the tracker lost the subject, or `outside_safe_zone` when
 * the subject lands outside the Safe Zone with the chosen crop. Neighboring ranges with
 * the same reason are merged.
 */

type Transform = NonNullable<ClipV1["transform"]>;

export interface SubjectSample {
  readonly sourceUs: number;
  /** Where the subject is, or null when the tracker lost it. */
  readonly point: SourcePoint | null;
}

const IDENTITY: Transform = {
  x: 0,
  y: 0,
  scale: 1,
  rotationDeg: 0,
  cropTop: 0,
  cropRight: 0,
  cropBottom: 0,
  cropLeft: 0,
};

const round = (value: number) => Math.round(value * 1e6) / 1e6;
const clamp = (value: number, min: number, max: number) => Math.min(Math.max(value, min), max);

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0.5)
    : ((sorted[middle - 1] ?? 0.5) + (sorted[middle] ?? 0.5)) / 2;
}

/**
 * Where a source point lands on the canvas, as shares of the canvas width and height,
 * using the compositor's placement (contain after crop, then scale and offset). Rotation
 * is ignored.
 */
export function sourceToCanvas(
  point: SourcePoint,
  transform: Transform | null,
  sourceAspect: number,
  aspectRatio: TimelineVariantV1["aspectRatio"],
): { x: number; y: number } {
  const t = transform ?? IDENTITY;
  const canvas = CANVAS_SIZES[aspectRatio];
  const keepX = 1 - t.cropLeft - t.cropRight;
  const keepY = 1 - t.cropTop - t.cropBottom;
  const sw = sourceAspect * keepX;
  const sh = keepY;
  const fit = Math.min(canvas.width / sw, canvas.height / sh) * t.scale;
  const px = (point.x * sourceAspect - t.cropLeft * sourceAspect - sw / 2) * fit;
  const py = (point.y - t.cropTop - sh / 2) * fit;
  return {
    x: (canvas.width / 2 + t.x * canvas.width + px) / canvas.width,
    y: (canvas.height / 2 + t.y * canvas.height + py) / canvas.height,
  };
}

/** The crop that keeps the window size and centers it on the subject's median position. */
export function followSubject(
  transform: Transform | null,
  sourceAspect: number,
  aspectRatio: TimelineVariantV1["aspectRatio"],
  points: readonly SourcePoint[],
): Transform {
  const canvas = CANVAS_SIZES[aspectRatio];
  let t = transform ?? IDENTITY;
  const uncropped = t.cropLeft + t.cropRight + t.cropTop + t.cropBottom === 0;
  if (uncropped && sourceAspect > canvas.width / canvas.height + 1e-9) {
    t = { ...t, ...pick(cropToAspect(sourceAspect, canvas.width / canvas.height)) };
  }
  if (points.length === 0) return { ...t };
  const keepX = 1 - t.cropLeft - t.cropRight;
  const keepY = 1 - t.cropTop - t.cropBottom;
  const next = { ...t };
  if (keepX < 1) {
    const left = clamp(median(points.map((p) => p.x)) - keepX / 2, 0, 1 - keepX);
    next.cropLeft = round(left);
    next.cropRight = round(1 - keepX - left);
  }
  if (keepY < 1) {
    const top = clamp(median(points.map((p) => p.y)) - keepY / 2, 0, 1 - keepY);
    next.cropTop = round(top);
    next.cropBottom = round(1 - keepY - top);
  }
  return next;
}

function pick(t: Transform) {
  return {
    cropLeft: t.cropLeft,
    cropRight: t.cropRight,
    cropTop: t.cropTop,
    cropBottom: t.cropBottom,
  };
}

export interface ReframeInput {
  readonly variant: TimelineVariantV1;
  readonly clip: ClipV1;
  readonly sourceAspect: number;
  readonly designated: { readonly point: SourcePoint; readonly atSourceUs: number };
  /** Samples in source time order. A still image has one. */
  readonly samples: readonly SubjectSample[];
  readonly method: ClipReframeV1["method"];
}

export interface ReframeResult {
  readonly transform: Transform;
  readonly reframe: ClipReframeV1;
}

export function planReframe(input: ReframeInput): ReframeResult {
  const { variant, clip, sourceAspect } = input;
  const sourceEnd = clip.sourceStartUs + clip.sourceDurationUs;
  const samples = [...input.samples]
    .filter((sample) => sample.sourceUs >= clip.sourceStartUs && sample.sourceUs < sourceEnd)
    .sort((a, b) => a.sourceUs - b.sourceUs);
  if (samples.length === 0 || (samples[0]?.sourceUs ?? 0) > clip.sourceStartUs) {
    // Nothing known before the first sample: assume the designated position.
    samples.unshift({ sourceUs: clip.sourceStartUs, point: input.designated.point });
  }
  const tracked = samples.flatMap((sample) => (sample.point === null ? [] : [sample.point]));
  const transform = followSubject(clip.transform, sourceAspect, variant.aspectRatio, tracked);
  const zone = SAFE_ZONES[variant.safeZonePreset].safe;

  const flagged: FlaggedRange[] = [];
  samples.forEach((sample, index) => {
    const startUs = sample.sourceUs;
    const endUs = samples[index + 1]?.sourceUs ?? sourceEnd;
    if (endUs <= startUs) return;
    const reason =
      sample.point === null
        ? "subject_lost"
        : insideRect(
              sourceToCanvas(sample.point, transform, sourceAspect, variant.aspectRatio),
              zone,
            )
          ? null
          : "outside_safe_zone";
    if (reason === null) return;
    const last = flagged.at(-1);
    if (last !== undefined && last.reason === reason && last.endUs === startUs) {
      flagged[flagged.length - 1] = { ...last, endUs };
    } else {
      flagged.push({ startUs, endUs, reason });
    }
  });

  return {
    transform,
    reframe: {
      subject: input.designated.point,
      designatedAtSourceUs: input.designated.atSourceUs,
      method: input.method,
      flaggedSourceRanges: flagged,
    },
  };
}

export function buildReframeCommand(
  variantId: string,
  clipId: string,
  result: ReframeResult | null,
): Extract<EditCommandV1, { type: "set_reframe" }> {
  return {
    type: "set_reframe",
    variantId,
    clipId,
    reframe: result?.reframe ?? null,
    transform: result?.transform ?? null,
  };
}

/** A flagged source range as it now sits on the Timeline, or null when trimmed away. */
export function flaggedTimelineRange(clip: ClipV1, range: FlaggedRange): TimeRange | null {
  const sourceEnd = clip.sourceStartUs + clip.sourceDurationUs;
  const startUs = Math.max(range.startUs, clip.sourceStartUs);
  const endUs = Math.min(range.endUs, sourceEnd);
  if (endUs <= startUs) return null;
  const rate = clip.timelineDurationUs / clip.sourceDurationUs;
  return {
    startUs: clip.timelineStartUs + Math.round((startUs - clip.sourceStartUs) * rate),
    endUs: clip.timelineStartUs + Math.round((endUs - clip.sourceStartUs) * rate),
  };
}

export interface FlaggedTimelineRange extends TimeRange {
  readonly clipId: string;
  readonly reason: FlaggedRange["reason"];
}

/** Every flagged range of a variant on its Timeline, in time order. */
export function flaggedRanges(variant: TimelineVariantV1): FlaggedTimelineRange[] {
  const result: FlaggedTimelineRange[] = [];
  for (const [clipId, reframe] of Object.entries(variant.reframes ?? {})) {
    const clip = variant.tracks.flatMap((track) => track.clips).find((item) => item.id === clipId);
    if (clip === undefined) continue;
    for (const range of reframe.flaggedSourceRanges) {
      const placed = flaggedTimelineRange(clip, range);
      if (placed !== null) result.push({ ...placed, clipId, reason: range.reason });
    }
  }
  return result.sort((a, b) => a.startUs - b.startUs || a.clipId.localeCompare(b.clipId));
}
