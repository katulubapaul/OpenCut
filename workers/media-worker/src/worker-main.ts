/*
 * Entry point of one media worker process, started by createForkedMediaWorkerLauncher.
 * It runs exactly one job, reports progress and a single result over IPC, and exits.
 * If the service disappears (the IPC channel closes), the job is cancelled so FFmpeg is
 * stopped and partial outputs are removed.
 */
import {
  createMediaProcessAdapters,
  isMediaProcessError,
  MEDIA_PROCESS_ERROR_CODES,
} from "@opencut/media-process";

import { toMediaWorkerError } from "./errors.js";
import { runMediaJob } from "./job-runner.js";
import {
  HostToWorkerMessageSchema,
  type HostToWorkerMessage,
  type WorkerToHostMessage,
} from "./protocol.js";

/** Exit when no job arrives, so an orphaned worker never lingers. */
const IDLE_EXIT_MS = 30_000;

const controller = new AbortController();
let started = false;

function send(message: WorkerToHostMessage, after?: () => void): void {
  if (process.send === undefined || !process.connected) {
    after?.();
    return;
  }
  process.send(message, undefined, {}, () => after?.());
}

function exit(code: number): void {
  process.exitCode = code;
  if (process.connected) process.disconnect();
}

const idleTimer = setTimeout(() => exit(1), IDLE_EXIT_MS);

async function execute(message: Extract<HostToWorkerMessage, { type: "run" }>): Promise<void> {
  const { job, tools } = message;
  const media = createMediaProcessAdapters({
    ffmpegPath: tools.ffmpegPath ?? undefined,
    ffprobePath: tools.ffprobePath ?? undefined,
  });
  let result: WorkerToHostMessage;
  try {
    const output = await runMediaJob(job, {
      media,
      signal: controller.signal,
      onProgress: (progress) => send({ type: "progress", jobId: job.jobId, progress }),
    });
    result = { type: "completed", jobId: job.jobId, output };
  } catch (error) {
    result =
      controller.signal.aborted &&
      isMediaProcessError(error) &&
      error.code === MEDIA_PROCESS_ERROR_CODES.cancelled
        ? { type: "cancelled", jobId: job.jobId }
        : { type: "failed", jobId: job.jobId, error: toMediaWorkerError(error) };
  }
  send(result, () => exit(0));
}

process.on("message", (raw: unknown) => {
  const parsed = HostToWorkerMessageSchema.safeParse(raw);
  if (!parsed.success) {
    controller.abort();
    exit(2);
    return;
  }
  const message = parsed.data;
  if (message.type === "cancel") {
    controller.abort();
    if (!started) exit(0);
    return;
  }
  if (started) return;
  started = true;
  clearTimeout(idleTimer);
  void execute(message);
});

process.on("disconnect", () => {
  controller.abort();
  clearTimeout(idleTimer);
});
