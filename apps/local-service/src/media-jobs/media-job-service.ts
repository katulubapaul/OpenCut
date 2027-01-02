import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  CONTRACT_SCHEMA_VERSION,
  MediaJobOutputV1Schema,
  type MediaJobActionRequestV1,
  type MediaJobOperation,
  type MediaJobOutputV1,
  type MediaJobV1,
  type SourceAssetV1,
} from "@opencut/contracts";
import {
  isTransientMediaJobError,
  MEDIA_WORKER_ERROR_CODES,
  MEDIA_WORKER_PROTOCOL_VERSION,
  MediaJobSettingsSchema,
  type MediaJobSettings,
  type MediaWorkerError,
  type MediaWorkerJob,
  type MediaWorkerLauncher,
  type MediaWorkerOutcome,
  type MediaWorkerProgress,
  type MediaWorkerRun,
} from "@opencut/media-worker";
import type { ProjectStoreDatabase } from "@opencut/project-store/database";
import {
  MediaJobRepository,
  type MediaJobOperationRecord,
  type MediaJobRecord,
} from "@opencut/project-store/media-jobs";
import type { ProjectDirectoryPaths } from "@opencut/project-store/paths";
import { OutboxRepository, ProjectRepository } from "@opencut/project-store/repository";
import { runInTransaction } from "@opencut/project-store/transaction";

import { SERVICE_ERROR_CODES, ServiceError, isServiceError } from "../errors.js";
import { projectDirectoryPathsFor } from "../paths.js";
import type { OutboxPublisher } from "../projects/event-publisher.js";
import { appendProjectEvents } from "../projects/project-events.js";
import type { ProjectService } from "../projects/project-service.js";
import type { LocalServiceLogger } from "../server.js";
import { automaticDerivedMedia, derivedMediaSettings } from "./derived-media-plan.js";

/*
 * The persistent media job queue.
 *
 * Jobs are rows in SQLite (migration 5). Every state change commits together with a
 * `job.changed` outbox event, and a proxy job's descriptor commits in the same
 * transaction as the job's final state (ProjectService.updateAssetProxy). Each job runs
 * in its own worker process through a MediaWorkerLauncher; at most `concurrency` run at
 * once, oldest first.
 *
 * Retries: a transient failure (worker crash, timeout, unclassified FFmpeg exit, write
 * failure) is retried automatically with exponential backoff until `maxAttempts`
 * attempts have run; permanent failures (missing FFmpeg, rejected path, missing or
 * undecodable source) fail on the first attempt. A manual retry of a failed or cancelled
 * job grants it another `maxAttempts` attempts.
 *
 * Interrupted jobs: a graceful shutdown cancels running workers and puts their jobs back
 * in the queue without counting the stopped attempt. A job still `running` at startup
 * was interrupted by a crash; the interrupted attempt counts, so the job is re-queued if
 * attempts remain and otherwise fails with MEDIA_JOB_INTERRUPTED. A job whose
 * cancellation was requested becomes `cancelled` in both cases. Work directories of
 * interrupted attempts are removed.
 *
 * Proxy failure never breaks an asset: after the final failed attempt the asset's proxy
 * descriptor is recorded with status `failed`, so Preview keeps using the Source Asset.
 * The descriptor's `uri` is meaningful only when its status is `ready`.
 */

export const MEDIA_JOB_ERROR_CODES = {
  notFound: "MEDIA_JOB_NOT_FOUND",
  notCancellable: "MEDIA_JOB_NOT_CANCELLABLE",
  notRetryable: "MEDIA_JOB_NOT_RETRYABLE",
  alreadyActive: "MEDIA_JOB_ALREADY_ACTIVE",
  notApplicable: "MEDIA_JOB_NOT_APPLICABLE",
  interrupted: "MEDIA_JOB_INTERRUPTED",
  assetUnavailable: "MEDIA_ASSET_UNAVAILABLE",
  conflict: "MEDIA_JOB_CONFLICT",
} as const;

export interface MediaJobTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
}

const systemTimers: MediaJobTimers = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs).unref(),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface MediaJobServiceOptions {
  readonly storage: ProjectStoreDatabase;
  readonly publisher: OutboxPublisher;
  readonly projects: ProjectService;
  readonly launcher: MediaWorkerLauncher;
  /** Directories Source Assets may be read from, as for asset import. */
  readonly mediaRoots?: readonly string[];
  /** Jobs running at once. Defaults to 1; at most 4. */
  readonly concurrency?: number;
  /** Attempts per job before it fails. Defaults to 3. */
  readonly maxAttempts?: number;
  /** First automatic retry delay; doubles per attempt. Defaults to 2 seconds. */
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  /** Minimum interval between persisted progress updates of one job. Defaults to 500 ms. */
  readonly progressIntervalMs?: number;
  /** Time limit for one FFmpeg run. Defaults to 2 hours. */
  readonly jobTimeoutMs?: number;
  /** Queue proxies, thumbnails, and waveforms after imports. Defaults to true. */
  readonly automaticJobs?: boolean;
  /** Upper bound for stopping workers during shutdown. Defaults to 20 seconds. */
  readonly closeTimeoutMs?: number;
  readonly timers?: MediaJobTimers;
  readonly now?: () => Date;
  readonly createId?: () => string;
  readonly logger?: LocalServiceLogger;
}

export interface MediaJobMutationResult {
  readonly status: number;
  readonly body: { readonly job: MediaJobV1 };
  readonly replayed: boolean;
}

interface RunningJob {
  readonly run: MediaWorkerRun;
  readonly workDirectory: string;
  readonly outcomeHandled: Promise<void>;
  lastWriteAtMs: number;
  lastPercent: number;
  lastPhase: string;
}

const MAX_CONCURRENCY = 4;
const SAFE_FILE_TOKEN = /^[A-Za-z0-9_-]{1,128}$/;
const WORK_DIRECTORY_NAME = "media-jobs";

const OUTPUT_EXTENSIONS: Readonly<Record<MediaJobOperationRecord, string>> = {
  proxy: ".mp4",
  thumbnail: ".jpg",
  waveform: ".peaks.json",
  audio_extraction: ".wav",
};

function isQueueOperation(operation: MediaJobOperation): operation is MediaJobOperationRecord {
  return (
    operation === "proxy" ||
    operation === "thumbnail" ||
    operation === "waveform" ||
    operation === "audio_extraction"
  );
}

/** A file-name-safe token for an ID. Server-generated IDs pass through unchanged. */
function fileToken(id: string): string {
  return SAFE_FILE_TOKEN.test(id) ? id : createHash("sha256").update(id).digest("hex").slice(0, 32);
}

function positiveInteger(value: number | undefined, fallback: number, name: string): number {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new TypeError(`${name} must be a positive integer.`);
  }
  return result;
}

function parseOutput(json: string | null): MediaJobOutputV1 | null {
  if (json === null) return null;
  try {
    const parsed = MediaJobOutputV1Schema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** The public form of a job record. */
export function toMediaJobV1(record: MediaJobRecord): MediaJobV1 {
  return {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    kind: "media",
    id: record.jobId,
    projectId: record.projectId,
    assetId: record.assetId,
    operation: record.operation,
    status: record.status,
    progress: {
      percent: Math.round(record.progressPercent * 100) / 100,
      phase: record.progressPhase,
      processedDurationUs: record.processedDurationUs,
      estimatedCompletionAt: null,
    },
    attempt: record.attempt,
    maxAttempts: record.maxAttempts,
    errorCode: record.errorCode,
    errorMessage: record.errorMessage,
    output: parseOutput(record.outputJson),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    nextAttemptAt: record.nextAttemptAt,
  };
}

function jobNotFound(): ServiceError {
  return new ServiceError(404, MEDIA_JOB_ERROR_CODES.notFound, "The media job does not exist.");
}

export class MediaJobService {
  readonly #storage: ProjectStoreDatabase;
  readonly #jobs: MediaJobRepository;
  readonly #projectsRepository: ProjectRepository;
  readonly #outbox: OutboxRepository;
  readonly #publisher: OutboxPublisher;
  readonly #projects: ProjectService;
  readonly #launcher: MediaWorkerLauncher;
  readonly #mediaRoots: readonly string[];
  readonly #concurrency: number;
  readonly #maxAttempts: number;
  readonly #retryBaseDelayMs: number;
  readonly #retryMaxDelayMs: number;
  readonly #progressIntervalMs: number;
  readonly #jobTimeoutMs: number;
  readonly #automaticJobs: boolean;
  readonly #closeTimeoutMs: number;
  readonly #timers: MediaJobTimers;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #logger: LocalServiceLogger | undefined;
  readonly #running = new Map<string, RunningJob>();
  readonly #settling = new Set<Promise<void>>();
  #retryTimer: unknown = null;
  #started = false;
  #stopping = false;
  #closed: Promise<void> | null = null;

  public constructor(options: MediaJobServiceOptions) {
    this.#storage = options.storage;
    this.#jobs = new MediaJobRepository(options.storage.database);
    this.#projectsRepository = new ProjectRepository(options.storage.database);
    this.#outbox = new OutboxRepository(options.storage.database);
    this.#publisher = options.publisher;
    this.#projects = options.projects;
    this.#launcher = options.launcher;
    this.#mediaRoots = [...(options.mediaRoots ?? [])];
    this.#concurrency = Math.min(
      MAX_CONCURRENCY,
      positiveInteger(options.concurrency, 1, "concurrency"),
    );
    this.#maxAttempts = positiveInteger(options.maxAttempts, 3, "maxAttempts");
    this.#retryBaseDelayMs = positiveInteger(options.retryBaseDelayMs, 2_000, "retryBaseDelayMs");
    this.#retryMaxDelayMs = positiveInteger(options.retryMaxDelayMs, 60_000, "retryMaxDelayMs");
    this.#progressIntervalMs = positiveInteger(
      options.progressIntervalMs,
      500,
      "progressIntervalMs",
    );
    this.#jobTimeoutMs = positiveInteger(options.jobTimeoutMs, 2 * 60 * 60 * 1_000, "jobTimeoutMs");
    this.#automaticJobs = options.automaticJobs ?? true;
    this.#closeTimeoutMs = positiveInteger(options.closeTimeoutMs, 20_000, "closeTimeoutMs");
    this.#timers = options.timers ?? systemTimers;
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
    this.#logger = options.logger;
  }

  /** Recovers jobs interrupted by an unexpected exit, then starts processing the queue. */
  public async start(): Promise<void> {
    if (this.#started || this.#stopping) return;
    this.#started = true;
    const interrupted = this.#jobs.listByStatus("running");
    for (const record of interrupted) {
      try {
        this.#settleInterrupted(record, true);
      } catch (error) {
        this.#logError("An interrupted media job could not be recovered", error);
      }
    }
    await Promise.all(
      interrupted.map((record) => this.#removeWorkDirectory(record, record.attempt)),
    );
    this.#pump();
  }

  /** Stops scheduling, cancels running workers, and re-queues their jobs. */
  public close(): Promise<void> {
    this.#closed ??= this.#close();
    return this.#closed;
  }

  /** Queues the automatic derived media for newly imported Source Assets. */
  public enqueueDerivedMedia(projectId: string, assets: readonly SourceAssetV1[]): MediaJobV1[] {
    if (!this.#automaticJobs || this.#stopping) return [];
    const planned = assets.flatMap((asset) =>
      automaticDerivedMedia(asset).map((settings) => ({ asset, settings })),
    );
    if (planned.length === 0) return [];
    const jobs = this.#transaction(() =>
      planned.map(({ asset, settings }) => this.#insertQueued(projectId, asset.id, settings)),
    );
    this.#pump();
    return jobs.map(toMediaJobV1);
  }

  /**
   * Queues one operation for a Source Asset, for example audio extraction before
   * transcription. Returns the existing queued or running job when there is one.
   */
  public enqueue(projectId: string, assetId: string, operation: MediaJobOperation): MediaJobV1 {
    this.#assertOpen();
    const snapshot = this.#projects.loadProject(projectId);
    const asset = snapshot.assets[assetId];
    const settings =
      asset === undefined || !isQueueOperation(operation)
        ? null
        : derivedMediaSettings(asset, operation);
    if (asset === undefined || settings === null) {
      throw new ServiceError(
        422,
        MEDIA_JOB_ERROR_CODES.notApplicable,
        asset === undefined
          ? "The Source Asset does not exist."
          : `A ${operation} job does not apply to this Source Asset.`,
      );
    }
    const record = this.#transaction(() => this.#insertQueued(projectId, assetId, settings));
    this.#pump();
    return toMediaJobV1(record);
  }

  /** file: URI written by the newest completed job of this kind for the asset, if any. */
  public latestOutputUri(
    projectId: string,
    assetId: string,
    operation: MediaJobOperation,
  ): string | undefined {
    let latest: MediaJobV1 | undefined;
    for (const job of this.list(projectId, assetId)) {
      if (job.operation !== operation || job.status !== "completed" || job.output === null)
        continue;
      if (latest === undefined || latest.updatedAt <= job.updatedAt) latest = job;
    }
    return latest?.output?.uri;
  }

  public list(projectId: string, assetId?: string): MediaJobV1[] {
    this.#assertProject(projectId);
    return this.#jobs.listForProject(projectId, assetId).map(toMediaJobV1);
  }

  /**
   * Cancels a job. A queued job is cancelled at once (200). A running job is asked to
   * stop (202, phase `cancelling`); its worker removes partial outputs and the job then
   * becomes `cancelled`. Cancelling a cancelled job returns it unchanged; completed and
   * failed jobs cannot be cancelled.
   */
  public cancel(
    projectId: string,
    jobId: string,
    body: MediaJobActionRequestV1,
  ): MediaJobMutationResult {
    let stopRunning = false;
    const result = this.#mutate(projectId, jobId, "cancel", body, (record) => {
      const at = this.#timestamp();
      switch (record.status) {
        case "cancelled":
          return { status: 200, record };
        case "completed":
        case "failed":
          throw new ServiceError(
            409,
            MEDIA_JOB_ERROR_CODES.notCancellable,
            `A ${record.status} media job cannot be cancelled.`,
          );
        case "queued":
          return { status: 200, record: this.#write(record, this.#cancelledFields(at)) };
        case "running":
          if (!this.#running.has(record.jobId)) {
            return { status: 200, record: this.#write(record, this.#cancelledFields(at)) };
          }
          if (record.cancelRequested) return { status: 202, record };
          stopRunning = true;
          return {
            status: 202,
            record: this.#write(record, {
              cancelRequested: true,
              progressPhase: "cancelling",
              updatedAt: at,
            }),
          };
      }
    });
    if (stopRunning && !result.replayed) this.#running.get(jobId)?.run.cancel();
    if (!result.replayed) this.#pump();
    return result;
  }

  /**
   * Re-queues a failed or cancelled job with another `maxAttempts` attempts. Rejected
   * when the job is still active or completed, or when another active job already
   * covers the same asset and operation.
   */
  public retry(
    projectId: string,
    jobId: string,
    body: MediaJobActionRequestV1,
  ): MediaJobMutationResult {
    const result = this.#mutate(projectId, jobId, "retry", body, (record) => {
      if (record.status !== "failed" && record.status !== "cancelled") {
        throw new ServiceError(
          409,
          MEDIA_JOB_ERROR_CODES.notRetryable,
          `A ${record.status} media job cannot be retried.`,
        );
      }
      const active = this.#jobs.findActive(record.projectId, record.assetId, record.operation);
      if (active !== undefined) {
        throw new ServiceError(
          409,
          MEDIA_JOB_ERROR_CODES.alreadyActive,
          "Another job for this asset and operation is already queued or running.",
          { details: { jobId: active.jobId } },
        );
      }
      return {
        status: 200,
        record: this.#write(record, {
          status: "queued",
          maxAttempts: record.attempt + this.#maxAttempts,
          progressPercent: 0,
          progressPhase: "queued",
          processedDurationUs: null,
          errorCode: null,
          errorMessage: null,
          errorDetailsJson: null,
          cancelRequested: false,
          nextAttemptAt: null,
          updatedAt: this.#timestamp(),
          finishedAt: null,
        }),
      };
    });
    if (!result.replayed) this.#pump();
    return result;
  }

  /** Jobs currently running in workers. */
  public runningJobIds(): string[] {
    return [...this.#running.keys()];
  }

  /** Resolves once every result workers have already reported has been recorded. */
  public async whenSettled(): Promise<void> {
    while (this.#settling.size > 0) {
      await Promise.all([...this.#settling]);
    }
  }

  #track(handling: Promise<void>): Promise<void> {
    this.#settling.add(handling);
    void handling.finally(() => this.#settling.delete(handling)).catch(() => undefined);
    return handling;
  }

  async #close(): Promise<void> {
    this.#stopping = true;
    this.#clearRetryTimer();
    const running = [...this.#running.entries()];
    for (const [, entry] of running) entry.run.cancel();
    let timeout: unknown = null;
    await Promise.race([
      Promise.all(running.map(([, entry]) => entry.outcomeHandled)),
      new Promise<void>((resolve) => {
        timeout = this.#timers.setTimeout(resolve, this.#closeTimeoutMs);
      }),
    ]);
    if (timeout !== null) this.#timers.clearTimer(timeout);
    for (const [jobId] of running) {
      const record = this.#jobs.get(jobId);
      if (record?.status === "running") {
        try {
          this.#settleInterrupted(record, false);
        } catch (error) {
          this.#logError("An interrupted media job could not be re-queued", error);
        }
      }
    }
  }

  // Scheduling ----------------------------------------------------------------------

  #pump(): void {
    if (!this.#started || this.#stopping) return;
    this.#clearRetryTimer();
    const nowMs = this.#now().getTime();
    let nextDueMs = Number.POSITIVE_INFINITY;
    for (const record of this.#jobs.listByStatus("queued")) {
      const dueMs = record.nextAttemptAt === null ? nowMs : Date.parse(record.nextAttemptAt);
      if (dueMs > nowMs) {
        nextDueMs = Math.min(nextDueMs, dueMs);
        continue;
      }
      if (this.#running.size >= this.#concurrency) break;
      this.#startJob(record);
    }
    if (Number.isFinite(nextDueMs)) {
      this.#retryTimer = this.#timers.setTimeout(
        () => {
          this.#retryTimer = null;
          this.#pump();
        },
        Math.max(0, nextDueMs - nowMs),
      );
    }
  }

  #startJob(queued: MediaJobRecord): void {
    let prepared: { job: MediaWorkerJob; record: MediaJobRecord };
    try {
      prepared = this.#prepareRun(queued);
    } catch (error) {
      this.#failWithoutRunning(queued, error);
      return;
    }

    const { job, record } = prepared;
    let run: MediaWorkerRun;
    try {
      run = this.#launcher.launch(job, (progress) => this.#onProgress(job.jobId, progress));
    } catch {
      run = {
        outcome: Promise.resolve({
          status: "failed",
          error: {
            code: "MEDIA_WORKER_START_FAILED",
            message: "The media worker process could not be started.",
            details: null,
          },
        }),
        cancel: () => undefined,
      };
    }
    const entry: RunningJob = {
      run,
      workDirectory: job.workDirectory,
      outcomeHandled: run.outcome.then(
        (outcome) => this.#track(this.#onOutcome(record.jobId, outcome)),
        () => this.#track(this.#onOutcome(record.jobId, this.#crashOutcome())),
      ),
      lastWriteAtMs: this.#now().getTime(),
      lastPercent: 0,
      lastPhase: record.progressPhase,
    };
    this.#running.set(record.jobId, entry);
  }

  /** Marks the job running (one more attempt) and builds the worker's job description. */
  #prepareRun(queued: MediaJobRecord): { job: MediaWorkerJob; record: MediaJobRecord } {
    const snapshot = this.#projects.loadProject(queued.projectId);
    const asset = snapshot.assets[queued.assetId];
    if (asset === undefined || asset.availability !== "available") {
      throw new ServiceError(
        409,
        MEDIA_JOB_ERROR_CODES.assetUnavailable,
        "The Source Asset is missing or unavailable, so its derived media cannot be created.",
      );
    }
    const settings = MediaJobSettingsSchema.parse(JSON.parse(queued.settingsJson));
    const directories = projectDirectoryPathsFor(this.#storage.paths, queued.projectId);
    const attempt = queued.attempt + 1;
    const job: MediaWorkerJob = {
      protocolVersion: MEDIA_WORKER_PROTOCOL_VERSION,
      jobId: queued.jobId,
      projectId: queued.projectId,
      assetId: queued.assetId,
      inputPath: asset.sourceUri,
      outputPath: this.#outputPath(directories, queued),
      workDirectory: this.#workDirectory(directories, queued.jobId, attempt),
      directories: {
        projectRoot: directories.projectRoot,
        temporaryRoot: directories.temporaryRoot,
        proxyRoot: directories.proxyRoot,
        renderOutputRoot: directories.renderOutputRoot,
      },
      mediaRoots: [...this.#mediaRoots],
      sourceDurationUs: asset.probe.durationUs,
      settings,
      timeoutMs: this.#jobTimeoutMs,
    };
    const at = this.#timestamp();
    const record = this.#transaction(() =>
      this.#write(queued, {
        status: "running",
        attempt,
        progressPercent: 0,
        progressPhase: "starting",
        processedDurationUs: null,
        cancelRequested: false,
        nextAttemptAt: null,
        updatedAt: at,
        startedAt: at,
      }),
    );
    return { job, record };
  }

  #onProgress(jobId: string, progress: MediaWorkerProgress): void {
    const entry = this.#running.get(jobId);
    if (entry === undefined || this.#stopping) return;
    const nowMs = this.#now().getTime();
    const phaseChanged = progress.phase !== entry.lastPhase;
    const advanced = progress.percent > entry.lastPercent;
    if (!phaseChanged && (!advanced || nowMs - entry.lastWriteAtMs < this.#progressIntervalMs)) {
      return;
    }
    const record = this.#jobs.get(jobId);
    if (record?.status !== "running" || record.cancelRequested) return;
    entry.lastWriteAtMs = nowMs;
    entry.lastPercent = progress.percent;
    entry.lastPhase = progress.phase;
    try {
      this.#transaction(() =>
        this.#write(record, {
          progressPercent: progress.percent,
          progressPhase: progress.phase,
          processedDurationUs: progress.processedDurationUs,
          updatedAt: new Date(nowMs).toISOString(),
        }),
      );
    } catch (error) {
      this.#logError("Media job progress could not be recorded", error);
    }
  }

  async #onOutcome(jobId: string, outcome: MediaWorkerOutcome): Promise<void> {
    const entry = this.#running.get(jobId);
    try {
      // The worker has stopped; remove whatever a crashed worker left behind.
      if (entry !== undefined) {
        await rm(entry.workDirectory, { recursive: true, force: true }).catch((error: unknown) =>
          this.#logError("A media job work directory could not be removed", error),
        );
      }
      const record = this.#jobs.get(jobId);
      if (record?.status !== "running") return;
      // During shutdown, stopped jobs are re-queued by close(); completed ones are kept.
      if (this.#stopping && outcome.status !== "completed") return;
      this.#settle(record, outcome);
    } catch (error) {
      this.#logError("A media job result could not be recorded", error);
    } finally {
      this.#running.delete(jobId);
      this.#pump();
    }
  }

  /**
   * Records a worker's result. A requested cancellation wins over a failure; a job that
   * finished before it could be stopped is completed, because its output is complete.
   */
  #settle(record: MediaJobRecord, outcome: MediaWorkerOutcome): void {
    const at = this.#timestamp();
    if (outcome.status === "cancelled" || (record.cancelRequested && outcome.status === "failed")) {
      this.#transaction(() => this.#write(record, this.#cancelledFields(at)));
      return;
    }

    if (outcome.status === "completed") {
      const completed: Partial<MediaJobRecord> = {
        status: "completed",
        progressPercent: 100,
        progressPhase: "completed",
        processedDurationUs: outcome.output.durationUs,
        outputJson: JSON.stringify(outcome.output),
        errorCode: null,
        errorMessage: null,
        errorDetailsJson: null,
        cancelRequested: false,
        updatedAt: at,
        finishedAt: at,
      };
      if (record.operation !== "proxy") {
        this.#transaction(() => this.#write(record, completed));
        return;
      }
      const settings = MediaJobSettingsSchema.parse(JSON.parse(record.settingsJson));
      if (settings.operation !== "proxy") throw new Error("Proxy job settings are invalid.");
      try {
        this.#projects.updateAssetProxy(
          record.projectId,
          record.assetId,
          {
            uri: outcome.output.uri,
            width: settings.width,
            height: settings.height,
            codec: "h264",
            status: "ready",
          },
          () => void this.#write(record, completed),
        );
      } catch (error) {
        this.#failPermanently(record, this.#errorFromException(error), at, false);
      }
      return;
    }

    const error = outcome.error;
    if (error.code === MEDIA_WORKER_ERROR_CODES.crashed) {
      this.#logger?.warn("A media worker stopped unexpectedly", {
        operation: record.operation,
        attempt: record.attempt,
        details: error.details,
      });
    }
    if (isTransientMediaJobError(error.code) && record.attempt < record.maxAttempts) {
      const delayMs = Math.min(
        this.#retryMaxDelayMs,
        this.#retryBaseDelayMs * 2 ** Math.max(0, record.attempt - 1),
      );
      this.#transaction(() =>
        this.#write(record, {
          status: "queued",
          progressPercent: 0,
          progressPhase: "waiting_to_retry",
          processedDurationUs: null,
          ...this.#errorFields(error),
          nextAttemptAt: new Date(this.#now().getTime() + delayMs).toISOString(),
          updatedAt: at,
        }),
      );
      return;
    }
    this.#failPermanently(record, error, at, true);
  }

  /**
   * Fails a job for good. A failed proxy job records a `failed` descriptor on the asset in
   * the same transaction, so Preview knows to keep using the Source Asset.
   */
  #failPermanently(
    record: MediaJobRecord,
    error: MediaWorkerError,
    at: string,
    recordProxyFailure: boolean,
  ): void {
    const failed: Partial<MediaJobRecord> = {
      status: "failed",
      progressPhase: "failed",
      ...this.#errorFields(error),
      outputJson: null,
      cancelRequested: false,
      nextAttemptAt: null,
      updatedAt: at,
      finishedAt: at,
    };
    if (recordProxyFailure && record.operation === "proxy") {
      try {
        const settings = MediaJobSettingsSchema.parse(JSON.parse(record.settingsJson));
        if (settings.operation === "proxy") {
          const directories = projectDirectoryPathsFor(this.#storage.paths, record.projectId);
          this.#projects.updateAssetProxy(
            record.projectId,
            record.assetId,
            {
              uri: pathToFileURL(this.#outputPath(directories, record)).href,
              width: settings.width,
              height: settings.height,
              codec: "h264",
              status: "failed",
            },
            () => void this.#write(record, failed),
          );
          return;
        }
      } catch (projectError) {
        this.#logError("A failed proxy could not be recorded on its Source Asset", projectError);
      }
    }
    this.#transaction(() => this.#write(record, failed));
  }

  /** Fails a queued job that could not be started, such as one whose asset is missing. */
  #failWithoutRunning(record: MediaJobRecord, error: unknown): void {
    try {
      this.#failPermanently(record, this.#errorFromException(error), this.#timestamp(), true);
    } catch (failure) {
      this.#logError("A media job could not be started or failed", failure);
    }
  }

  /**
   * Resolves a job left running by a shutdown (`crashed` false: the attempt is returned)
   * or found running at startup (`crashed` true: the attempt counts).
   */
  #settleInterrupted(record: MediaJobRecord, crashed: boolean): void {
    const at = this.#timestamp();
    if (record.cancelRequested) {
      this.#transaction(() => this.#write(record, this.#cancelledFields(at)));
      return;
    }
    const attempt = crashed ? record.attempt : Math.max(0, record.attempt - 1);
    const interrupted: MediaWorkerError = {
      code: MEDIA_JOB_ERROR_CODES.interrupted,
      message: crashed
        ? "The media job was interrupted because OpenCut stopped unexpectedly."
        : "The media job was interrupted because OpenCut was closing.",
      details: null,
    };
    if (attempt < record.maxAttempts) {
      this.#transaction(() =>
        this.#write(record, {
          status: "queued",
          attempt,
          progressPercent: 0,
          progressPhase: "queued",
          processedDurationUs: null,
          ...(crashed ? this.#errorFields(interrupted) : {}),
          nextAttemptAt: null,
          updatedAt: at,
        }),
      );
      return;
    }
    this.#failPermanently(record, interrupted, at, true);
  }

  // Persistence helpers -------------------------------------------------------------

  #insertQueued(projectId: string, assetId: string, settings: MediaJobSettings): MediaJobRecord {
    const existing = this.#jobs.findActive(projectId, assetId, settings.operation);
    if (existing !== undefined) return existing;
    const at = this.#timestamp();
    const record: MediaJobRecord = {
      jobId: this.#createId(),
      projectId,
      assetId,
      operation: settings.operation,
      status: "queued",
      attempt: 0,
      maxAttempts: this.#maxAttempts,
      progressPercent: 0,
      progressPhase: "queued",
      processedDurationUs: null,
      settingsJson: JSON.stringify(settings),
      outputJson: null,
      errorCode: null,
      errorMessage: null,
      errorDetailsJson: null,
      cancelRequested: false,
      nextAttemptAt: null,
      createdAt: at,
      updatedAt: at,
      startedAt: null,
      finishedAt: null,
    };
    this.#jobs.insert(record);
    this.#appendJobEvent(record);
    return record;
  }

  /** Compare-and-set update plus its `job.changed` event. Call inside a transaction. */
  #write(record: MediaJobRecord, changes: Partial<MediaJobRecord>): MediaJobRecord {
    const next: MediaJobRecord = { ...record, ...changes };
    if (!this.#jobs.update(next, record.status)) {
      throw new ServiceError(
        409,
        MEDIA_JOB_ERROR_CODES.conflict,
        "The media job changed while it was being updated. Reload the job list and try again.",
      );
    }
    this.#appendJobEvent(next);
    return next;
  }

  #appendJobEvent(record: MediaJobRecord): void {
    appendProjectEvents(this.#outbox, this.#createId, record.projectId, record.updatedAt, [
      { type: "job.changed", payload: toMediaJobV1(record) },
    ]);
  }

  /** Runs `work` in a transaction and publishes its events after the commit. */
  #transaction<T>(work: () => T): T {
    const result = runInTransaction(this.#storage.database, work);
    this.#publisher.drain();
    return result;
  }

  #mutate(
    projectId: string,
    jobId: string,
    action: "cancel" | "retry",
    body: MediaJobActionRequestV1,
    work: (record: MediaJobRecord) => { status: number; record: MediaJobRecord },
  ): MediaJobMutationResult {
    this.#assertOpen();
    this.#assertProject(projectId);
    const scope = `media-jobs:${projectId}`;
    const fingerprint = createHash("sha256")
      .update(JSON.stringify({ action, projectId, jobId, body }))
      .digest("hex");
    return this.#transaction((): MediaJobMutationResult => {
      const stored = this.#projectsRepository.getIdempotencyRecord(scope, body.idempotencyKey);
      if (stored !== undefined) {
        if (stored.requestFingerprint !== fingerprint) {
          throw new ServiceError(
            409,
            SERVICE_ERROR_CODES.idempotencyKeyConflict,
            "The idempotency key has already been used for a different request.",
          );
        }
        return {
          status: stored.responseStatus,
          body: JSON.parse(stored.responseJson) as { job: MediaJobV1 },
          replayed: true,
        };
      }
      const record = this.#jobs.get(jobId);
      if (record === undefined || record.projectId !== projectId) throw jobNotFound();
      const outcome = work(record);
      const responseBody = { job: toMediaJobV1(outcome.record) };
      this.#projectsRepository.insertIdempotencyRecord({
        scope,
        idempotencyKey: body.idempotencyKey,
        requestFingerprint: fingerprint,
        responseStatus: outcome.status,
        responseJson: JSON.stringify(responseBody),
        createdAt: this.#timestamp(),
      });
      return { status: outcome.status, body: responseBody, replayed: false };
    });
  }

  #cancelledFields(at: string): Partial<MediaJobRecord> {
    return {
      status: "cancelled",
      progressPhase: "cancelled",
      cancelRequested: false,
      nextAttemptAt: null,
      outputJson: null,
      updatedAt: at,
      finishedAt: at,
    };
  }

  #errorFields(error: MediaWorkerError): Partial<MediaJobRecord> {
    return {
      errorCode: error.code,
      errorMessage: error.message.length > 0 ? error.message : "The media job failed.",
      errorDetailsJson: error.details === null ? null : JSON.stringify(error.details),
    };
  }

  #errorFromException(error: unknown): MediaWorkerError {
    if (isServiceError(error)) {
      return { code: error.code, message: error.message, details: error.details };
    }
    return {
      code: SERVICE_ERROR_CODES.internalError,
      message: "The media job could not be completed because of an unexpected error.",
      details: null,
    };
  }

  #crashOutcome(): MediaWorkerOutcome {
    return {
      status: "failed",
      error: {
        code: "MEDIA_WORKER_CRASHED",
        message: "The media worker stopped unexpectedly before finishing the job.",
        details: null,
      },
    };
  }

  #outputPath(directories: ProjectDirectoryPaths, record: MediaJobRecord): string {
    const name = `${record.operation}-${fileToken(record.jobId)}${OUTPUT_EXTENSIONS[record.operation]}`;
    return record.operation === "audio_extraction"
      ? join(directories.temporaryRoot, "audio", fileToken(record.assetId), name)
      : join(directories.proxyRoot, fileToken(record.assetId), name);
  }

  #workDirectory(directories: ProjectDirectoryPaths, jobId: string, attempt: number): string {
    return join(
      directories.temporaryRoot,
      WORK_DIRECTORY_NAME,
      `${fileToken(jobId)}-${String(attempt)}`,
    );
  }

  async #removeWorkDirectory(record: MediaJobRecord, attempt: number): Promise<void> {
    try {
      const directories = projectDirectoryPathsFor(this.#storage.paths, record.projectId);
      await rm(this.#workDirectory(directories, record.jobId, attempt), {
        recursive: true,
        force: true,
      });
    } catch (error) {
      this.#logError("A media job work directory could not be removed", error);
    }
  }

  #assertProject(projectId: string): void {
    if (!this.#projects.projectExists(projectId)) {
      throw new ServiceError(
        404,
        SERVICE_ERROR_CODES.projectNotFound,
        "The project does not exist.",
      );
    }
  }

  #assertOpen(): void {
    if (this.#stopping) {
      throw new ServiceError(
        503,
        SERVICE_ERROR_CODES.serviceShuttingDown,
        "The local service is shutting down.",
      );
    }
  }

  #clearRetryTimer(): void {
    if (this.#retryTimer !== null) {
      this.#timers.clearTimer(this.#retryTimer);
      this.#retryTimer = null;
    }
  }

  #timestamp(): string {
    return this.#now().toISOString();
  }

  #logError(message: string, error: unknown): void {
    this.#logger?.error(message, { errorName: error instanceof Error ? error.name : "unknown" });
  }
}
