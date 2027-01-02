import { fork, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  buildMinimalEnvironment,
  nodeRuntimeVariables,
  MEDIA_PROCESS_ERROR_CODES,
  type EnvironmentSource,
} from "@opencut/media-process";

import { MEDIA_WORKER_ERROR_CODES, type MediaWorkerError } from "./errors.js";
import type { MediaWorkerLauncher, MediaWorkerOutcome, MediaWorkerRun } from "./launcher.js";
import {
  MediaWorkerJobSchema,
  MediaWorkerToolsSchema,
  WorkerToHostMessageSchema,
  type HostToWorkerMessage,
  type MediaWorkerJob,
  type MediaWorkerProgress,
  type MediaWorkerTools,
} from "./protocol.js";

/** The compiled worker entry next to this module (dist/worker-main.js). */
export const MEDIA_WORKER_ENTRY_PATH = fileURLToPath(new URL("./worker-main.js", import.meta.url));

export interface ForkedMediaWorkerOptions {
  /** Worker script. Defaults to MEDIA_WORKER_ENTRY_PATH. */
  readonly entryPath?: string;
  /** Configured FFmpeg and FFprobe paths. Null searches PATH inside the worker. */
  readonly tools?: Partial<MediaWorkerTools>;
  /**
   * Parent environment. Only the media allowlist (PATH, SYSTEMROOT, temp directories)
   * reaches the worker, so service secrets never enter it. Defaults to process.env.
   */
  readonly environment?: EnvironmentSource;
  /**
   * How long a cancelled worker may take to stop FFmpeg and clean up before it is
   * killed. Longer than FFmpeg's own graceful-stop window, so FFmpeg is not orphaned.
   */
  readonly cancelGraceMs?: number;
  /** How long a worker may take to exit after reporting its result. */
  readonly exitGraceMs?: number;
}

const DEFAULT_CANCEL_GRACE_MS = 15_000;
const DEFAULT_EXIT_GRACE_MS = 5_000;
/** How much of a crashed worker's error output is kept, to say why it stopped. */
const STDERR_TAIL_CHARS = 2_000;
/** How long to wait for that output after a crash. */
const STDERR_WAIT_MS = 500;

function failure(code: string, message: string, details: MediaWorkerError["details"] = null) {
  return { status: "failed", error: { code, message, details } } as const;
}

/**
 * Runs each media job in its own Node.js child process (`child_process.fork`) with an
 * allowlisted environment and no inherited flags. The service talks to it over IPC with
 * the validated protocol in protocol.ts. A worker that exits without a result, sends an
 * invalid message, or cannot start becomes a failed outcome, so the queue never hangs.
 */
export function createForkedMediaWorkerLauncher(
  options: ForkedMediaWorkerOptions = {},
): MediaWorkerLauncher {
  const entryPath = options.entryPath ?? MEDIA_WORKER_ENTRY_PATH;
  const tools: MediaWorkerTools = {
    ffmpegPath: options.tools?.ffmpegPath ?? null,
    ffprobePath: options.tools?.ffprobePath ?? null,
  };
  const environment = buildMinimalEnvironment(options.environment ?? process.env);
  const cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
  const exitGraceMs = options.exitGraceMs ?? DEFAULT_EXIT_GRACE_MS;

  return {
    launch(job: MediaWorkerJob, onProgress: (progress: MediaWorkerProgress) => void) {
      let child: ChildProcess;
      let cancelRequested = false;
      let result: MediaWorkerOutcome | null = null;
      let killTimer: NodeJS.Timeout | null = null;
      let resolveOutcome: (outcome: MediaWorkerOutcome) => void = () => undefined;
      const outcome = new Promise<MediaWorkerOutcome>((resolve) => {
        resolveOutcome = resolve;
      });

      if (!MediaWorkerToolsSchema.safeParse(tools).success) {
        resolveOutcome(
          failure(
            MEDIA_PROCESS_ERROR_CODES.binaryMissing,
            "The configured ffmpeg or ffprobe path is not an absolute path. Check the FFmpeg paths in OpenCut settings.",
          ),
        );
        return { outcome, cancel: () => undefined };
      }
      if (!MediaWorkerJobSchema.safeParse(job).success) {
        resolveOutcome(
          failure(
            MEDIA_WORKER_ERROR_CODES.protocolError,
            "The media job description is invalid, so no worker was started.",
          ),
        );
        return { outcome, cancel: () => undefined };
      }

      try {
        child = fork(entryPath, [], {
          execArgv: [],
          // The allowlist, plus what the worker needs to run on this same Node.js.
          env: { ...environment, ...nodeRuntimeVariables() },
          // Error output is kept (the end of it) so a crash can say why it happened.
          stdio: ["ignore", "ignore", "pipe", "ipc"],
          serialization: "json",
          windowsHide: true,
        });
      } catch {
        resolveOutcome(
          failure(
            MEDIA_WORKER_ERROR_CODES.startFailed,
            "The media worker process could not be started.",
          ),
        );
        return { outcome, cancel: () => undefined };
      }

      let stderrTail = "";
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk: string) => {
        stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
      });

      const killLater = (delayMs: number): void => {
        if (killTimer !== null) return;
        killTimer = setTimeout(() => child.kill("SIGKILL"), delayMs);
        killTimer.unref();
      };

      const finish = (value: MediaWorkerOutcome): void => {
        if (result !== null) return;
        result = value;
        killLater(exitGraceMs);
      };

      const send = (message: HostToWorkerMessage): void => {
        if (!child.connected) return;
        // A send to a worker that already exited fails; the exit handler reports that.
        child.send(message, () => undefined);
      };

      child.on("message", (raw: unknown) => {
        if (result !== null) return;
        const parsed = WorkerToHostMessageSchema.safeParse(raw);
        if (!parsed.success || parsed.data.jobId !== job.jobId) {
          finish(
            failure(
              MEDIA_WORKER_ERROR_CODES.protocolError,
              "The media worker sent an invalid message and was stopped.",
            ),
          );
          child.kill("SIGKILL");
          return;
        }
        const message = parsed.data;
        switch (message.type) {
          case "progress":
            try {
              onProgress(message.progress);
            } catch {
              // Progress observers must not affect the job.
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
        // A process that never started emits no exit event, so resolve here.
        if (child.pid === undefined && result === null) {
          result = failure(
            MEDIA_WORKER_ERROR_CODES.startFailed,
            "The media worker process could not be started.",
          );
          resolveOutcome(result);
        }
      });

      child.once("exit", (code, signal) => {
        if (killTimer !== null) clearTimeout(killTimer);
        if (result !== null || cancelRequested) {
          result ??= { status: "cancelled" };
          resolveOutcome(result);
          return;
        }
        // A crash: let the last of its error output arrive, then say why it stopped.
        const report = (): void => {
          result ??= failure(
            MEDIA_WORKER_ERROR_CODES.crashed,
            "The media worker stopped unexpectedly before finishing the job.",
            { exitCode: code, signal, stderr: stderrTail.trim() },
          );
          resolveOutcome(result);
        };
        const stderr = child.stderr;
        if (stderr === null || stderr.readableEnded) {
          report();
          return;
        }
        const waited = setTimeout(report, STDERR_WAIT_MS);
        stderr.once("close", () => {
          clearTimeout(waited);
          report();
        });
      });

      send({ type: "run", job, tools });

      const run: MediaWorkerRun = {
        outcome,
        cancel() {
          if (cancelRequested || result !== null) return;
          cancelRequested = true;
          send({ type: "cancel" });
          killLater(cancelGraceMs);
        },
      };
      return run;
    },
  };
}
