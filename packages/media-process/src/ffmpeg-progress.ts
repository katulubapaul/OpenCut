/**
 * One block of `ffmpeg -progress` output. FFmpeg writes `key=value` lines and ends every
 * block with `progress=continue`, or `progress=end` after the last one.
 */
export interface FfmpegProgress {
  /** Output timestamp reached so far, in integer microseconds. Null while unknown. */
  readonly outTimeUs: number | null;
  /** Encoding speed relative to real time, for example 2.5 for "2.5x". Null while unknown. */
  readonly speed: number | null;
  /** True for the final block (`progress=end`). */
  readonly done: boolean;
}

/** Longest line kept while waiting for a newline. Longer lines are discarded. */
const MAX_LINE_LENGTH = 1024;

const CLOCK_TIME = /^(\d+):([0-5]\d):([0-5]\d)(?:\.(\d{1,9}))?$/;

function parseInteger(value: string): number | null {
  if (!/^\d+$/.test(value)) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/** Converts "HH:MM:SS.ffffff" into integer microseconds. */
export function parseFfmpegClockTime(value: string): number | null {
  const match = CLOCK_TIME.exec(value.trim());
  if (match === null) {
    return null;
  }
  const [, hours, minutes, seconds, fraction = ""] = match;
  const micros = Number(fraction.padEnd(6, "0").slice(0, 6));
  const total =
    ((Number(hours) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1_000_000 + micros;
  return Number.isSafeInteger(total) ? total : null;
}

function parseSpeed(value: string): number | null {
  const match = /^(\d+(?:\.\d+)?)x$/.exec(value.trim());
  if (match === null) {
    return null;
  }
  const speed = Number(match[1]);
  return Number.isFinite(speed) ? speed : null;
}

/**
 * Returns a stdout chunk handler that parses `-progress pipe:1` output and calls
 * `onProgress` once per completed block. The output is untrusted text: unknown keys,
 * "N/A" values, negative timestamps, and over-long lines are ignored.
 *
 * `out_time_us` is preferred. Older builds misname microseconds as `out_time_ms`, so that
 * key is read as microseconds too, and `out_time` is the fallback.
 */
export function createFfmpegProgressParser(
  onProgress: (progress: FfmpegProgress) => void,
): (chunk: Buffer | string) => void {
  let pending = "";
  let block = new Map<string, string>();

  const flush = (done: boolean): void => {
    const outTimeUs =
      parseInteger(block.get("out_time_us") ?? "") ??
      parseInteger(block.get("out_time_ms") ?? "") ??
      parseFfmpegClockTime(block.get("out_time") ?? "");
    const speed = parseSpeed(block.get("speed") ?? "");
    block = new Map();
    onProgress({ outTimeUs, speed, done });
  };

  const handleLine = (line: string): void => {
    const separator = line.indexOf("=");
    if (separator <= 0) {
      return;
    }
    const key = line.slice(0, separator).trim();
    const value = line.slice(separator + 1).trim();
    if (key === "progress") {
      flush(value === "end");
      return;
    }
    block.set(key, value);
  };

  return (chunk) => {
    pending += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    let newline = pending.search(/\r?\n/);
    while (newline !== -1) {
      const line = pending.slice(0, newline);
      pending = pending.slice(pending[newline] === "\r" ? newline + 2 : newline + 1);
      if (line.length <= MAX_LINE_LENGTH) {
        handleLine(line);
      }
      newline = pending.search(/\r?\n/);
    }
    if (pending.length > MAX_LINE_LENGTH) {
      pending = "";
    }
  };
}

/**
 * Maps an output timestamp onto a 0-100 percentage of the expected duration. Returns
 * null when either value is unknown; never exceeds 100.
 */
export function progressPercent(outTimeUs: number | null, durationUs: number): number | null {
  if (outTimeUs === null || !Number.isFinite(durationUs) || durationUs <= 0) {
    return null;
  }
  return Math.min(100, Math.max(0, (outTimeUs / durationUs) * 100));
}
