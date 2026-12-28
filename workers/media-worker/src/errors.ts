import type { JsonValue } from "@opencut/contracts";
import { isMediaProcessError, MEDIA_PROCESS_ERROR_CODES } from "@opencut/media-process";

/** Stable codes for failures that happen around, rather than inside, FFmpeg. */
export const MEDIA_WORKER_ERROR_CODES = {
  /** The worker process exited without reporting a result. */
  crashed: "MEDIA_WORKER_CRASHED",
  /** The operating system could not start the worker process. */
  startFailed: "MEDIA_WORKER_START_FAILED",
  /** The worker sent a message that does not match the protocol. */
  protocolError: "MEDIA_WORKER_PROTOCOL_ERROR",
  /** An output could not be written or moved into place. */
  outputWriteFailed: "MEDIA_OUTPUT_WRITE_FAILED",
  /** FFmpeg finished without producing any output bytes. */
  outputEmpty: "MEDIA_OUTPUT_EMPTY",
  /** An unexpected error inside the worker. Details are never exposed. */
  internalError: "MEDIA_WORKER_INTERNAL_ERROR",
} as const;

/** A redacted failure that is safe to persist on a job record and show to the Creator. */
export interface MediaWorkerError {
  readonly code: string;
  readonly message: string;
  readonly details: JsonValue | null;
}

/** A worker-side failure with a stable code and an already-redacted message. */
export class MediaWorkerJobError extends Error {
  public readonly code: string;

  public constructor(code: string, message: string) {
    super(message);
    this.name = "MediaWorkerJobError";
    this.code = code;
  }
}

/**
 * Failures worth retrying automatically: the process was interrupted, timed out, or hit
 * an unclassified error that may not recur. A missing binary, a rejected path, missing or
 * undecodable input, and cancellation are permanent and fail on the first attempt.
 */
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  MEDIA_WORKER_ERROR_CODES.crashed,
  MEDIA_WORKER_ERROR_CODES.startFailed,
  MEDIA_WORKER_ERROR_CODES.outputWriteFailed,
  MEDIA_PROCESS_ERROR_CODES.timeout,
  MEDIA_PROCESS_ERROR_CODES.nonZeroExit,
  MEDIA_PROCESS_ERROR_CODES.spawnFailed,
  MEDIA_PROCESS_ERROR_CODES.readFailed,
]);

export function isTransientMediaJobError(code: string): boolean {
  return TRANSIENT_CODES.has(code);
}

/** Converts anything thrown by a job into a redacted MediaWorkerError. */
export function toMediaWorkerError(error: unknown): MediaWorkerError {
  if (isMediaProcessError(error)) {
    const structured = error.toStructuredError();
    return { code: structured.code, message: structured.message, details: structured.details };
  }
  if (error instanceof MediaWorkerJobError) {
    return { code: error.code, message: error.message, details: null };
  }
  return {
    code: MEDIA_WORKER_ERROR_CODES.internalError,
    message: "The media worker encountered an unexpected error.",
    details: null,
  };
}

/** Wraps a filesystem error from writing or moving an output without exposing paths. */
export function outputWriteError(error: unknown): MediaWorkerJobError {
  const code = error instanceof Error && "code" in error ? String(error.code) : "";
  const message =
    code === "ENOSPC"
      ? "There is not enough disk space to write the media output. Free some space, then retry."
      : code === "EACCES" || code === "EPERM"
        ? "OpenCut is not allowed to write the media output. Check the project folder permissions, then retry."
        : "The media output could not be written.";
  return new MediaWorkerJobError(MEDIA_WORKER_ERROR_CODES.outputWriteFailed, message);
}
