import type { JsonValue, StructuredError } from "@opencut/contracts";

/**
 * Stable error codes for FFmpeg and FFprobe process adapters. Codes use UPPER_SNAKE_CASE,
 * matching the local service and timeline-core, so job records and API errors can carry
 * them unchanged.
 */
export const MEDIA_PROCESS_ERROR_CODES = {
  /** The ffmpeg or ffprobe executable is not configured, not found, or not executable. */
  binaryMissing: "MEDIA_BINARY_MISSING",
  /** An input or output path is malformed or resolves outside the allowed roots. */
  pathRejected: "MEDIA_PATH_REJECTED",
  /** An input path is inside an allowed root but does not exist or is not a file. */
  inputMissing: "MEDIA_INPUT_MISSING",
  /** The tool reported that the input is corrupt or in an unsupported format. */
  unsupportedInput: "MEDIA_UNSUPPORTED_INPUT",
  /** The caller's AbortSignal stopped the process. */
  cancelled: "MEDIA_PROCESS_CANCELLED",
  /** The process exceeded its time limit. */
  timeout: "MEDIA_PROCESS_TIMEOUT",
  /** The process exited with a non-zero status or a signal for an unclassified reason. */
  nonZeroExit: "MEDIA_PROCESS_FAILED",
  /** Captured standard output exceeded its byte limit. */
  outputLimitExceeded: "MEDIA_OUTPUT_LIMIT_EXCEEDED",
  /** The operating system could not start the process for a reason other than a missing binary. */
  spawnFailed: "MEDIA_SPAWN_FAILED",
  /** FFprobe succeeded but its JSON could not be converted into a MediaProbe. */
  invalidProbeOutput: "MEDIA_PROBE_OUTPUT_INVALID",
  /** The caller supplied an argument the adapter refuses to pass to the tool. */
  invalidArgument: "MEDIA_INVALID_ARGUMENT",
  /** FFprobe decoded the file, but its container format is not in the Supported Media list. */
  unsupportedFormat: "MEDIA_UNSUPPORTED_FORMAT",
  /** FFprobe decoded the file, but a stream codec is not in the Supported Media list. */
  unsupportedCodec: "MEDIA_UNSUPPORTED_CODEC",
  /** The file's size or modification time changed while it was being fingerprinted or probed. */
  sourceChanged: "MEDIA_SOURCE_CHANGED",
  /** The file could not be read while computing its fingerprint. */
  readFailed: "MEDIA_READ_FAILED",
} as const;

export type MediaProcessErrorCode =
  (typeof MEDIA_PROCESS_ERROR_CODES)[keyof typeof MEDIA_PROCESS_ERROR_CODES];

/** Redacted diagnostic details that are safe to log, persist, and show to the Creator. */
export interface MediaProcessDiagnostics {
  readonly tool: "ffmpeg" | "ffprobe" | null;
  readonly exitCode: number | null;
  readonly signal: string | null;
  /** The redacted tail of standard error. Absolute paths outside known roots are removed. */
  readonly stderrTail: string;
  readonly stderrTruncated: boolean;
}

/**
 * An error whose message and diagnostics are already redacted. Callers may expose it
 * without further filtering. It never carries environment values or raw absolute paths.
 */
export class MediaProcessError extends Error {
  public readonly code: MediaProcessErrorCode;
  public readonly diagnostics: MediaProcessDiagnostics | null;

  public constructor(
    code: MediaProcessErrorCode,
    message: string,
    diagnostics: MediaProcessDiagnostics | null = null,
  ) {
    super(message);
    this.name = "MediaProcessError";
    this.code = code;
    this.diagnostics = diagnostics;
  }

  public toStructuredError(): StructuredError {
    const details: JsonValue | null =
      this.diagnostics === null
        ? null
        : {
            tool: this.diagnostics.tool,
            exitCode: this.diagnostics.exitCode,
            signal: this.diagnostics.signal,
            stderrTail: this.diagnostics.stderrTail,
            stderrTruncated: this.diagnostics.stderrTruncated,
          };
    return { code: this.code, message: this.message, details, currentRevision: null };
  }
}

export function isMediaProcessError(error: unknown): error is MediaProcessError {
  return error instanceof MediaProcessError;
}
