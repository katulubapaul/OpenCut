import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import type { MediaProcessAdapters } from "./adapters.js";
import type { MediaPathPolicy } from "./paths.js";

/*
 * Local subject tracking for automatic reframing (Requirement 6.6). Nothing leaves this
 * computer.
 *
 * FFmpeg decodes the Clip's source range into small grayscale frames (160 pixels wide,
 * a few per second). A patch around the designated point is then followed by template
 * matching: in each frame, the position near the previous one with the lowest mean
 * absolute difference wins. When even the best match differs too much, the subject is
 * reported lost for that frame, and the search widens until it is found again.
 *
 * This simple tracker suits a presenter or an object that moves smoothly. It reports
 * loss honestly instead of guessing, so the Creator gets a flagged range to fix.
 */

export interface GrayFrames {
  readonly width: number;
  readonly height: number;
  readonly frames: readonly Uint8Array[];
}

export interface TrackOptions {
  /** Half-size of the patch, in pixels. */
  readonly patchRadius?: number;
  /** How far the subject may move between frames, in pixels. */
  readonly searchRadius?: number;
  /** Mean absolute difference (0–255) above which the subject counts as lost. */
  readonly lostThreshold?: number;
}

export const DEFAULT_TRACK_OPTIONS: Required<TrackOptions> = {
  patchRadius: 6,
  searchRadius: 10,
  lostThreshold: 24,
};

/** Positions in pixels, or null when lost; one per frame. */
export function trackTemplate(
  input: GrayFrames,
  start: { readonly frame: number; readonly x: number; readonly y: number },
  options: TrackOptions = {},
): ({ x: number; y: number } | null)[] {
  const { patchRadius: r, searchRadius, lostThreshold } = { ...DEFAULT_TRACK_OPTIONS, ...options };
  const { width, height, frames } = input;
  const clampX = (x: number) => Math.min(Math.max(Math.round(x), r), width - 1 - r);
  const clampY = (y: number) => Math.min(Math.max(Math.round(y), r), height - 1 - r);
  const origin = frames[start.frame];
  if (origin === undefined || width <= 2 * r || height <= 2 * r) return frames.map(() => null);

  const cx = clampX(start.x);
  const cy = clampY(start.y);
  const size = 2 * r + 1;
  const template = new Uint8Array(size * size);
  for (let dy = -r; dy <= r; dy += 1) {
    for (let dx = -r; dx <= r; dx += 1) {
      template[(dy + r) * size + dx + r] = origin[(cy + dy) * width + cx + dx] ?? 0;
    }
  }
  const difference = (frame: Uint8Array, x: number, y: number, limit: number) => {
    let total = 0;
    const cap = limit * size * size;
    for (let dy = -r; dy <= r; dy += 1) {
      const row = (y + dy) * width + x;
      const templateRow = (dy + r) * size + r;
      for (let dx = -r; dx <= r; dx += 1) {
        total += Math.abs((frame[row + dx] ?? 0) - (template[templateRow + dx] ?? 0));
      }
      if (total > cap) return Number.POSITIVE_INFINITY;
    }
    return total / (size * size);
  };
  const search = (frame: Uint8Array, near: { x: number; y: number }, radius: number) => {
    let best = { x: near.x, y: near.y, score: Number.POSITIVE_INFINITY };
    for (let y = clampY(near.y - radius); y <= clampY(near.y + radius); y += 1) {
      for (let x = clampX(near.x - radius); x <= clampX(near.x + radius); x += 1) {
        const score = difference(frame, x, y, Math.min(best.score, 255));
        if (score < best.score) best = { x, y, score };
      }
    }
    return best;
  };

  const result: ({ x: number; y: number } | null)[] = frames.map(() => null);
  result[start.frame] = { x: cx, y: cy };
  const follow = (step: 1 | -1) => {
    let last = { x: cx, y: cy };
    let missed = 0;
    for (let index = start.frame + step; index >= 0 && index < frames.length; index += step) {
      const frame = frames[index];
      if (frame === undefined) break;
      const radius = searchRadius * (1 + Math.min(missed, 4));
      const best = search(frame, last, radius);
      if (best.score <= lostThreshold) {
        last = { x: best.x, y: best.y };
        result[index] = last;
        missed = 0;
      } else {
        missed += 1;
      }
    }
  };
  follow(1);
  follow(-1);
  return result;
}

export interface SubjectTrackRequest {
  readonly policy: MediaPathPolicy;
  readonly inputPath: string;
  /** Where FFmpeg may write its temporary frame file; must be a policy output root. */
  readonly temporaryDirectory: string;
  readonly sourceStartUs: number;
  readonly sourceDurationUs: number;
  /** Source picture size, to keep the frame shape. */
  readonly sourceWidth: number;
  readonly sourceHeight: number;
  /** Designated subject, as shares of the picture, and when. */
  readonly subject: { readonly x: number; readonly y: number };
  readonly designatedAtSourceUs: number;
  readonly framesPerSecond?: number;
  readonly signal?: AbortSignal;
}

export interface SubjectTrackSample {
  readonly sourceUs: number;
  readonly point: { readonly x: number; readonly y: number } | null;
}

export const TRACKING_WIDTH = 160;
/** Long Clips are sampled less often so a frame file stays below about 30 MB. */
const MAX_FRAMES = 2_000;

/** Decodes the range with FFmpeg and follows the subject. */
export async function trackSubjectWithFfmpeg(
  media: Pick<MediaProcessAdapters, "ffmpeg">,
  request: SubjectTrackRequest,
): Promise<SubjectTrackSample[]> {
  const width = TRACKING_WIDTH;
  const height = Math.max(
    16,
    2 * Math.round((TRACKING_WIDTH * request.sourceHeight) / request.sourceWidth / 2),
  );
  const seconds = request.sourceDurationUs / 1_000_000;
  const fps = Math.min(request.framesPerSecond ?? 4, MAX_FRAMES / Math.max(seconds, 0.001));
  const output = join(request.temporaryDirectory, `track-${randomUUID()}.gray`);
  try {
    await media.ffmpeg({
      policy: request.policy,
      inputs: [
        {
          path: request.inputPath,
          options: [
            "-ss",
            (request.sourceStartUs / 1_000_000).toFixed(6),
            "-t",
            seconds.toFixed(6),
          ],
        },
      ],
      outputs: [
        {
          path: output,
          options: [
            "-an",
            "-vf",
            `fps=${fps.toFixed(6)},scale=${String(width)}:${String(height)},format=gray`,
            "-f",
            "rawvideo",
          ],
        },
      ],
      overwrite: true,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
    });
    const bytes = await readFile(output);
    const frameSize = width * height;
    const frames: Uint8Array[] = [];
    for (let offset = 0; offset + frameSize <= bytes.byteLength; offset += frameSize) {
      frames.push(new Uint8Array(bytes.buffer, bytes.byteOffset + offset, frameSize));
    }
    const timeOf = (index: number) => request.sourceStartUs + Math.round((index * 1_000_000) / fps);
    const startFrame = Math.min(
      Math.max(
        Math.round(((request.designatedAtSourceUs - request.sourceStartUs) * fps) / 1_000_000),
        0,
      ),
      Math.max(frames.length - 1, 0),
    );
    const positions = trackTemplate(
      { width, height, frames },
      {
        frame: startFrame,
        x: request.subject.x * (width - 1),
        y: request.subject.y * (height - 1),
      },
    );
    return positions.map((point, index) => ({
      sourceUs: timeOf(index),
      point: point === null ? null : { x: point.x / (width - 1), y: point.y / (height - 1) },
    }));
  } finally {
    await rm(output, { force: true });
  }
}
