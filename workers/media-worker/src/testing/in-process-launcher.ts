import { isMediaProcessError, MEDIA_PROCESS_ERROR_CODES } from "@opencut/media-process";

import { toMediaWorkerError } from "../errors.js";
import { runMediaJob, type RunMediaJobOptions } from "../job-runner.js";
import type { MediaWorkerLauncher, MediaWorkerOutcome } from "../launcher.js";

/**
 * Runs jobs in the calling process with the given adapters, usually backed by the fake
 * spawn from @opencut/media-process. For tests only: it offers no process isolation.
 */
export function createInProcessMediaWorkerLauncher(
  media: RunMediaJobOptions["media"],
): MediaWorkerLauncher {
  return {
    launch(job, onProgress) {
      const controller = new AbortController();
      const outcome = runMediaJob(job, { media, signal: controller.signal, onProgress }).then(
        (output): MediaWorkerOutcome => ({ status: "completed", output }),
        (error: unknown): MediaWorkerOutcome =>
          controller.signal.aborted &&
          isMediaProcessError(error) &&
          error.code === MEDIA_PROCESS_ERROR_CODES.cancelled
            ? { status: "cancelled" }
            : { status: "failed", error: toMediaWorkerError(error) },
      );
      return { outcome, cancel: () => controller.abort() };
    },
  };
}
