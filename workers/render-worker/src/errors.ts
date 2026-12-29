import { isMediaProcessError, MEDIA_PROCESS_ERROR_CODES } from "@opencut/media-process";
import { RenderGraphError } from "@opencut/render-graph";

import type { RenderWorkerError } from "./protocol.js";

/*
 * Render failures with stable codes and messages that say what to do (Requirement 8.6).
 * Messages never contain paths, FFmpeg output, or other details that could reveal more
 * than the Creator needs; the Project is never changed by a failed render.
 */

export const RENDER_ERROR_CODES = {
  invalidJob: "RENDER_JOB_INVALID",
  binaryMissing: "RENDER_FFMPEG_MISSING",
  inputMissing: "RENDER_INPUT_MISSING",
  diskFull: "RENDER_DISK_FULL",
  permissionDenied: "RENDER_PERMISSION_DENIED",
  encodeFailed: "RENDER_ENCODE_FAILED",
  timeout: "RENDER_TIMEOUT",
  outputInvalid: "RENDER_OUTPUT_INVALID",
  outputExists: "RENDER_OUTPUT_EXISTS",
  crashed: "RENDER_WORKER_CRASHED",
  startFailed: "RENDER_WORKER_START_FAILED",
  protocolError: "RENDER_WORKER_PROTOCOL_ERROR",
  interrupted: "RENDER_INTERRUPTED",
  internal: "RENDER_INTERNAL_ERROR",
  overlayFailed: "RENDER_OVERLAY_FAILED",
} as const;

export const RENDER_ERROR_MESSAGES: Readonly<Record<string, string>> = {
  [RENDER_ERROR_CODES.invalidJob]:
    "The export settings are not valid. Check the version and preset, then try again.",
  [RENDER_ERROR_CODES.binaryMissing]:
    "FFmpeg is not installed or could not be found. Install FFmpeg, then export again.",
  [RENDER_ERROR_CODES.inputMissing]:
    "A media file used in the timeline is missing or cannot be read. Relink it, then export again.",
  [RENDER_ERROR_CODES.diskFull]:
    "There is not enough disk space to write the video. Free some space, then export again.",
  [RENDER_ERROR_CODES.permissionDenied]:
    "OpenCut is not allowed to write to the export folder. Check its permissions, then export again.",
  [RENDER_ERROR_CODES.encodeFailed]:
    "FFmpeg could not encode the video. Try again; if it keeps failing, check the clips around the failure.",
  [RENDER_ERROR_CODES.timeout]:
    "The export took too long and was stopped. Try again with a shorter timeline.",
  [RENDER_ERROR_CODES.outputInvalid]:
    "The finished file did not match the export settings, so it was discarded. Export again.",
  [RENDER_ERROR_CODES.outputExists]:
    "A file with that name already exists in the export folder. Choose another name.",
  [RENDER_ERROR_CODES.crashed]:
    "The export stopped unexpectedly. Your project is unchanged; export again.",
  [RENDER_ERROR_CODES.startFailed]:
    "The export process could not be started. Restart OpenCut, then export again.",
  [RENDER_ERROR_CODES.protocolError]:
    "The export process sent an invalid message and was stopped. Export again.",
  [RENDER_ERROR_CODES.interrupted]: "OpenCut stopped during the export.",
  [RENDER_ERROR_CODES.internal]: "The export failed because of an unexpected error. Export again.",
  [RENDER_ERROR_CODES.overlayFailed]:
    "A picture used as an overlay could not be read. Use a PNG, JPEG, or WebP file, then export again.",
};

export class RenderJobError extends Error {
  public constructor(public readonly code: string) {
    super(RENDER_ERROR_MESSAGES[code] ?? RENDER_ERROR_MESSAGES[RENDER_ERROR_CODES.internal]!);
    this.name = "RenderJobError";
  }
}

export function renderError(code: string): RenderWorkerError {
  return {
    code,
    message: RENDER_ERROR_MESSAGES[code] ?? RENDER_ERROR_MESSAGES[RENDER_ERROR_CODES.internal]!,
  };
}

function fsCode(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : "";
}

/** Classifies anything a render throws. */
export function toRenderError(error: unknown): RenderWorkerError {
  if (error instanceof RenderJobError) return renderError(error.code);
  if (error instanceof RenderGraphError) return renderError(RENDER_ERROR_CODES.invalidJob);
  if (isMediaProcessError(error)) {
    const stderr = error.diagnostics?.stderrTail ?? "";
    if (/No space left on device|ENOSPC|Disk quota exceeded/i.test(stderr))
      return renderError(RENDER_ERROR_CODES.diskFull);
    switch (error.code) {
      case MEDIA_PROCESS_ERROR_CODES.binaryMissing:
        return renderError(RENDER_ERROR_CODES.binaryMissing);
      case MEDIA_PROCESS_ERROR_CODES.inputMissing:
      case MEDIA_PROCESS_ERROR_CODES.pathRejected:
        return renderError(RENDER_ERROR_CODES.inputMissing);
      case MEDIA_PROCESS_ERROR_CODES.timeout:
        return renderError(RENDER_ERROR_CODES.timeout);
      default:
        return renderError(
          /Permission denied/i.test(stderr)
            ? RENDER_ERROR_CODES.permissionDenied
            : RENDER_ERROR_CODES.encodeFailed,
        );
    }
  }
  const code = fsCode(error);
  if (code === "ENOSPC" || code === "EDQUOT") return renderError(RENDER_ERROR_CODES.diskFull);
  if (code === "EACCES" || code === "EPERM" || code === "EROFS")
    return renderError(RENDER_ERROR_CODES.permissionDenied);
  if (code === "EEXIST") return renderError(RENDER_ERROR_CODES.outputExists);
  return renderError(RENDER_ERROR_CODES.internal);
}
