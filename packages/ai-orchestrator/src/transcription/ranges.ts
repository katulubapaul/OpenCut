import type { TimeRange } from "@opencut/contracts";

/*
 * Half-open source-time ranges in integer microseconds.
 */

/** Sorts, clamps to [0, durationUs), and merges overlapping or touching ranges. */
export function normalizeRanges(ranges: readonly TimeRange[], durationUs: number): TimeRange[] {
  const clamped = ranges
    .map((range) => ({
      startUs: Math.max(0, Math.min(range.startUs, durationUs)),
      endUs: Math.max(0, Math.min(range.endUs, durationUs)),
    }))
    .filter((range) => range.endUs > range.startUs)
    .sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs);
  const merged: TimeRange[] = [];
  for (const range of clamped) {
    const last = merged.at(-1);
    if (last !== undefined && range.startUs <= last.endUs) {
      merged[merged.length - 1] = {
        startUs: last.startUs,
        endUs: Math.max(last.endUs, range.endUs),
      };
    } else {
      merged.push(range);
    }
  }
  return merged;
}

export function rangesEqual(a: readonly TimeRange[], b: readonly TimeRange[]): boolean {
  return (
    a.length === b.length &&
    a.every(
      (range, index) => range.startUs === b[index]?.startUs && range.endUs === b[index]?.endUs,
    )
  );
}

/** Whether `inner` lies entirely inside one of `outer` (normalized). */
export function isCovered(inner: TimeRange, outer: readonly TimeRange[]): boolean {
  return outer.some((range) => inner.startUs >= range.startUs && inner.endUs <= range.endUs);
}

export function overlaps(a: TimeRange, b: TimeRange): boolean {
  return a.startUs < b.endUs && b.startUs < a.endUs;
}

/** Splits ranges into chunks of at most `maxChunkUs`. */
export function chunkRanges(ranges: readonly TimeRange[], maxChunkUs: number): TimeRange[] {
  if (!Number.isSafeInteger(maxChunkUs) || maxChunkUs <= 0) {
    throw new RangeError("maxChunkUs must be a positive integer.");
  }
  const chunks: TimeRange[] = [];
  for (const range of ranges) {
    for (let start = range.startUs; start < range.endUs; start += maxChunkUs) {
      chunks.push({ startUs: start, endUs: Math.min(range.endUs, start + maxChunkUs) });
    }
  }
  return chunks;
}

/** `ranges` minus `remove`, both normalized. */
export function subtractRanges(
  ranges: readonly TimeRange[],
  remove: readonly TimeRange[],
): TimeRange[] {
  let result = [...ranges];
  for (const cut of remove) {
    result = result.flatMap((range) => {
      if (!overlaps(range, cut)) return [range];
      const pieces: TimeRange[] = [];
      if (range.startUs < cut.startUs) pieces.push({ startUs: range.startUs, endUs: cut.startUs });
      if (cut.endUs < range.endUs) pieces.push({ startUs: cut.endUs, endUs: range.endUs });
      return pieces;
    });
  }
  return result;
}
