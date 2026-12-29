import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  buildMinimalEnvironment,
  nodeRuntimeVariables,
  type EnvironmentSource,
} from "@opencut/media-process";

import { RENDER_ERROR_CODES, renderError } from "./errors.js";
import {
  RenderWorkerJobSchema,
  RenderWorkerToHostSchema,
  RenderWorkerToolsSchema,
  type HostToRenderWorker,
  type RenderOutput,
  type RenderWorkerError,
  type RenderWorkerJob,
  type RenderWorkerProgress,
  type RenderWorkerTools,
} from "./protocol.js";

export type RenderWorkerOutcome =
  | { readonly status: "completed"; readonly output: RenderOutput }
  | { readonly status: "failed"; readonly error: RenderWorkerError }
  | { readonly status: "cancelled" };

/** One Render Job running in a worker. */
export interface RenderWorkerRun {
  /** Resolves once the job ended and the worker stopped. Never rejects. */
  readonly outcome: Promise<RenderWorkerOutcome>;
  /** Asks the worker to stop; it is killed if it has not stopped after the grace time. */
  cancel(): void;
}

export interface RenderWorkerLauncher {
  launch(
    job: RenderWorkerJob,
    onProgress: (progress: RenderWorkerProgress) => void,
  ): RenderWorkerRun;
}

export const RENDER_WORKER_ENTRY_PATH = fileURLToPath(new URL("./worker-main.js", import.meta.url));

export interface ForkedRenderWorkerOptions {
  readonly entryPath?: string;
  readonly tools?: Partial<RenderWorkerTools>;
  /** Parent environment; only the media allowlist reaches the worker. */
  readonly environment?: EnvironmentSource;
  /**
   * How long a cancelled worker may take to stop FFmpeg (which itself gets a graceful
   * "q", then is killed) and remove its scratch folder before the worker is killed.
   */
  readonly cancelGraceMs?: number;
  readonly exitGraceMs?: number;
}

/**
 * Runs each Render Job in its own Node.js process with an allowlisted environment, so a
 * crash, a hang, or a decoder bug never takes the editor or the service down.
 * Cancellation escalates: a cancel message, FFmpeg's graceful stop, then SIGKILL.
 */
export function createForkedRenderWorkerLauncher(
  options: ForkedRenderWorkerOptions = {},
): RenderWorkerLauncher {
  const entryPath = options.entryPath ?? RENDER_WORKER_ENTRY_PATH;
  const tools: RenderWorkerTools = {
    ffmpegPath: options.tools?.ffmpegPath ?? null,
    ffprobePath: options.tools?.ffprobePath ?? null,
  };
  const environment = buildMinimalEnvironment(options.environment ?? process.env);
  const cancelGraceMs = options.cancelGraceMs ?? 15_000;
  const exitGraceMs = options.exitGraceMs ?? 5_000;

  return {
    launch(job, onProgress) {
      let resolveOutcome: (outcome: RenderWorkerOutcome) => void = () => undefined;
      const outcome = new Promise<RenderWorkerOutcome>((resolve) => {
        resolveOutcome = resolve;
      });
      const failed = (code: string): RenderWorkerOutcome => ({
        status: "failed",
        error: renderError(code),
      });
      if (!RenderWorkerToolsSchema.safeParse(tools).success) {
        resolveOutcome(failed(RENDER_ERROR_CODES.binaryMissing));
        return { outcome, cancel: () => undefined };
      }
      if (!RenderWorkerJobSchema.safeParse(job).success) {
        resolveOutcome(failed(RENDER_ERROR_CODES.invalidJob));
        return { outcome, cancel: () => undefined };
      }
      let child: ChildProcess;
      try {
        child = fork(entryPath, [], {
          execArgv: [],
          // The allowlist, plus what the worker needs to run on this same Node.js.
          env: { ...environment, ...nodeRuntimeVariables() },
          stdio: ["ignore", "ignore", "ignore", "ipc"],
          serialization: "json",
          windowsHide: true,
          // Its own process group on POSIX, so FFmpeg can be stopped with the worker.
          detached: process.platform !== "win32",
        });
      } catch {
        resolveOutcome(failed(RENDER_ERROR_CODES.startFailed));
        return { outcome, cancel: () => undefined };
      }
      let result: RenderWorkerOutcome | null = null;
      let cancelRequested = false;
      let killTimer: NodeJS.Timeout | null = null;
      /** Kills the worker and anything it started (FFmpeg), so nothing is orphaned. */
      const killGroup = () => {
        if (child.pid !== undefined && process.platform !== "win32") {
          try {
            process.kill(-child.pid, "SIGKILL");
            return;
          } catch {
            // The group is already gone.
          }
        }
        child.kill("SIGKILL");
      };
      const killLater = (delayMs: number) => {
        if (killTimer !== null) return;
        killTimer = setTimeout(killGroup, delayMs);
        killTimer.unref();
      };
      const finish = (value: RenderWorkerOutcome) => {
        if (result !== null) return;
        result = value;
        killLater(exitGraceMs);
      };
      const send = (message: HostToRenderWorker) => {
        if (child.connected) child.send(message, () => undefined);
      };
      child.on("message", (raw: unknown) => {
        if (result !== null) return;
        const parsed = RenderWorkerToHostSchema.safeParse(raw);
        if (!parsed.success || parsed.data.jobId !== job.jobId) {
          finish(failed(RENDER_ERROR_CODES.protocolError));
          killGroup();
          return;
        }
        const message = parsed.data;
        switch (message.type) {
          case "progress":
            try {
              onProgress(message.progress);
            } catch {
              // Observers must not affect the job.
            }
            return;
          case "completed":
            finish({ status: "completed", output: message.output });
            return;
          case "failed":
            finish({ status: "failed", error: message.error });
            return;
          case "cancelled":
            finish({ status: "cancelled" });
            return;
        }
      });
      child.on("error", () => {
        if (child.pid === undefined && result === null) {
          result = failed(RENDER_ERROR_CODES.startFailed);
          resolveOutcome(result);
        }
      });
      child.once("exit", () => {
        if (killTimer !== null) clearTimeout(killTimer);
        // A worker that crashed or was killed may leave FFmpeg running; stop it too.
        if (process.platform !== "win32" && child.pid !== undefined) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            // Nothing left in the group.
          }
        }
        if (result === null)
          result = cancelRequested ? { status: "cancelled" } : failed(RENDER_ERROR_CODES.crashed);
        resolveOutcome(result);
      });
      send({ type: "run", job, tools });
      return {
        outcome,
        cancel() {
          if (cancelRequested || result !== null) return;
          cancelRequested = true;
          send({ type: "cancel" });
          killLater(cancelGraceMs);
        },
      };
    },
  };
}
