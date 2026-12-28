/*
 * Entry point of one Render Worker process, started by createForkedRenderWorkerLauncher.
 * It runs exactly one Render Job, reports progress and a single result over IPC, and
 * exits. If the service disappears (the IPC channel closes), the job is cancelled so
 * FFmpeg stops and the scratch folder is removed.
 */
import {
  createMediaProcessAdapters,
  isMediaProcessError,
  MEDIA_PROCESS_ERROR_CODES,
} from "@opencut/media-process";

import { toRenderError } from "./errors.js";
import { runRenderJob } from "./job-runner.js";
import {
  HostToRenderWorkerSchema,
  type HostToRenderWorker,
  type RenderWorkerToHost,
} from "./protocol.js";

/** Exit when no job arrives, so an orphaned worker never lingers. */
const IDLE_EXIT_MS = 30_000;
/** Progress messages at most this often; the last one before a phase change is sent. */
const PROGRESS_INTERVAL_MS = 250;

const controller = new AbortController();
let started = false;

function send(message: RenderWorkerToHost, after?: () => void): void {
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

async function execute(message: Extract<HostToRenderWorker, { type: "run" }>): Promise<void> {
  const { job, tools } = message;
  const media = createMediaProcessAdapters({
    ffmpegPath: tools.ffmpegPath ?? undefined,
    ffprobePath: tools.ffprobePath ?? undefined,
  });
  let lastSent = 0;
  let lastPhase = "";
  let result: RenderWorkerToHost;
  try {
    const output = await runRenderJob(job, {
      media,
      signal: controller.signal,
      onProgress: (progress) => {
        const now = Date.now();
        if (
          progress.phase === lastPhase &&
          now - lastSent < PROGRESS_INTERVAL_MS &&
          progress.percent < 100
        )
          return;
        lastSent = now;
        lastPhase = progress.phase;
        send({ type: "progress", jobId: job.jobId, progress });
      },
    });
    result = { type: "completed", jobId: job.jobId, output };
  } catch (error) {
    result =
      controller.signal.aborted &&
      (!isMediaProcessError(error) || error.code === MEDIA_PROCESS_ERROR_CODES.cancelled)
        ? { type: "cancelled", jobId: job.jobId }
        : { type: "failed", jobId: job.jobId, error: toRenderError(error) };
  }
  send(result, () => exit(0));
}

process.on("message", (raw: unknown) => {
  const parsed = HostToRenderWorkerSchema.safeParse(raw);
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
