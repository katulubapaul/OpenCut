import { MediaProbeSchema } from "@opencut/contracts";

import { MEDIA_PROCESS_ERROR_CODES, MediaProcessError } from "./errors.js";

/** The persisted probe shape from @opencut/contracts. */
export type MediaProbe = ReturnType<typeof MediaProbeSchema.parse>;
export type MediaProbeStream = MediaProbe["streams"][number];

const DECIMAL_SECONDS = /^(\d+)(?:\.(\d+))?$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Converts FFprobe decimal seconds ("12.345678") into integer microseconds without
 * floating-point drift. Returns null for "N/A", negatives, and malformed values.
 */
export function parseSecondsToMicroseconds(value: unknown): number | null {
  const text = typeof value === "number" && Number.isFinite(value) ? value.toString() : value;
  if (typeof text !== "string") {
    return null;
  }
  const match = DECIMAL_SECONDS.exec(text.trim());
  if (match === null) {
    return null;
  }
  const whole = Number(match[1]);
  const fraction = (match[2] ?? "").padEnd(7, "0");
  const micros = Number(fraction.slice(0, 6));
  const roundUp = Number(fraction[6]) >= 5 ? 1 : 0;
  const result = whole * 1_000_000 + micros + roundUp;
  return Number.isSafeInteger(result) ? result : null;
}

function parsePositiveInteger(value: unknown): number | null {
  const parsed =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseNonNegativeInteger(value: unknown): number | null {
  const parsed =
    typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

/** Parses an FFprobe rational such as "30000/1001". "0/0" and malformed values are null. */
export function parseFrameRate(value: unknown): number | null {
  if (typeof value !== "string") {
    return null;
  }
  const match = /^(\d+)\/(\d+)$/.exec(value.trim());
  if (match === null) {
    return null;
  }
  const numerator = Number(match[1]);
  const denominator = Number(match[2]);
  if (numerator <= 0 || denominator <= 0) {
    return null;
  }
  const rate = numerator / denominator;
  return Number.isFinite(rate) && rate > 0 ? rate : null;
}

function streamKind(codecType: unknown): MediaProbeStream["kind"] {
  return codecType === "video" || codecType === "audio" || codecType === "subtitle"
    ? codecType
    : "data";
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseStream(raw: unknown, position: number): MediaProbeStream {
  const stream = isRecord(raw) ? raw : {};
  const kind = streamKind(stream["codec_type"]);
  return {
    index: parseNonNegativeInteger(stream["index"]) ?? position,
    kind,
    codec: nonEmptyString(stream["codec_name"]) ?? "unknown",
    durationUs: parseSecondsToMicroseconds(stream["duration"]),
    width: kind === "video" ? parsePositiveInteger(stream["width"]) : null,
    height: kind === "video" ? parsePositiveInteger(stream["height"]) : null,
    frameRate:
      kind === "video"
        ? (parseFrameRate(stream["avg_frame_rate"]) ?? parseFrameRate(stream["r_frame_rate"]))
        : null,
    sampleRate: kind === "audio" ? parsePositiveInteger(stream["sample_rate"]) : null,
    channels: kind === "audio" ? parsePositiveInteger(stream["channels"]) : null,
  };
}

function invalidOutput(message: string): MediaProcessError {
  return new MediaProcessError(MEDIA_PROCESS_ERROR_CODES.invalidProbeOutput, message);
}

/**
 * Converts `ffprobe -print_format json -show_format -show_streams` output into the
 * contracts MediaProbe shape. The JSON is untrusted: every field is type-checked and the
 * result is validated against MediaProbeSchema. An input without streams is unsupported.
 */
export function parseFfprobeJson(json: string, fallbackSizeBytes: number): MediaProbe {
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    throw invalidOutput("ffprobe returned output that is not valid JSON.");
  }
  if (!isRecord(parsed)) {
    throw invalidOutput("ffprobe returned JSON without a top-level object.");
  }

  const format = isRecord(parsed["format"]) ? parsed["format"] : {};
  const rawStreams = Array.isArray(parsed["streams"]) ? parsed["streams"] : [];
  const streams = rawStreams.map(parseStream);

  if (streams.length === 0) {
    throw new MediaProcessError(
      MEDIA_PROCESS_ERROR_CODES.unsupportedInput,
      "The media file contains no audio, video, or image streams OpenCut can decode.",
    );
  }

  const streamDurations = streams
    .map((stream) => stream.durationUs)
    .filter((duration): duration is number => duration !== null);
  const probe = {
    format: nonEmptyString(format["format_name"]) ?? "unknown",
    durationUs:
      parseSecondsToMicroseconds(format["duration"]) ??
      (streamDurations.length > 0 ? Math.max(...streamDurations) : 0),
    sizeBytes: parseNonNegativeInteger(format["size"]) ?? fallbackSizeBytes,
    streams,
  };

  const result = MediaProbeSchema.safeParse(probe);
  if (!result.success) {
    throw invalidOutput("ffprobe output could not be converted into a media probe.");
  }
  return result.data;
}
