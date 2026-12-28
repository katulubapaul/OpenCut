import type { MediaJobOutputV1 } from "@opencut/contracts";

import type { MediaWorkerError } from "./errors.js";
import type { MediaWorkerJob, MediaWorkerProgress } from "./protocol.js";

export type MediaWorkerOutcome =
  | { readonly status: "completed"; readonly output: MediaJobOutputV1 }
  | { readonly status: "failed"; readonly error: MediaWorkerError }
  | { readonly status: "cancelled" };

/** One job running in a worker. */
export interface MediaWorkerRun {
  /**
   * Resolves once the job has ended and its worker has stopped. Never rejects: a crash
   * or protocol violation resolves as a failure.
   */
  readonly outcome: Promise<MediaWorkerOutcome>;
  /** Asks the worker to stop. The outcome is `cancelled` unless the job already finished. */
  cancel(): void;
}

/** Starts media jobs. The local service schedules jobs through this interface only. */
export interface MediaWorkerLauncher {
  launch(job: MediaWorkerJob, onProgress: (progress: MediaWorkerProgress) => void): MediaWorkerRun;
}
