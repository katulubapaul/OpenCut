import { cropVariantToRange } from "@opencut/timeline-core";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  CONTRACT_SCHEMA_VERSION,
  defaultRenderFileName,
  RenderJobV1Schema,
  type ExportOptionsResponseV1,
  type CreateRenderRequestV1,
  type JsonValue,
  type RenderJobV1,
} from "@opencut/contracts";
import type { ProjectStoreDatabase } from "@opencut/project-store/database";
import { RenderJobRepository, type RenderJobRow } from "@opencut/project-store/renders";
import { OutboxRepository } from "@opencut/project-store/repository";
import { runInTransaction } from "@opencut/project-store/transaction";
import {
  compileRenderGraph,
  EXPORT_PRESETS,
  RenderGraphError,
  RenderGraphSchema,
  type RenderGraph,
} from "@opencut/render-graph";
import {
  RENDER_ERROR_CODES,
  RENDER_ERROR_MESSAGES,
  type RenderWorkerLauncher,
  type RenderWorkerOutcome,
  type RenderWorkerProgress,
  type RenderWorkerRun,
} from "@opencut/render-worker";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import { projectDirectoryPathsFor } from "../paths.js";
import type { OutboxPublisher } from "../projects/event-publisher.js";
import { appendProjectEvents } from "../projects/project-events.js";
import type { ProjectService } from "../projects/project-service.js";
import type { LocalServiceLogger } from "../server.js";

/*
 * Render Jobs (Requirements 8.2–8.6).
 *
 * A job renders a video, or a still: one frame saved as a PNG picture, drawn by the same
 * graph and worker as the export so it shows exactly what the export would.
 *
 * Creating a job compiles the render graph from the revision the Creator saw and stores
 * it with the job, so later edits never change a queued or running export. Jobs wait in
 * a persistent queue and run one at a time, each in its own Render Worker process; the
 * editor stays usable meanwhile. Progress, phase, and an estimated completion time are
 * published as `job.changed` events.
 *
 * Cancelling a queued job stops it at once; a running one is asked to stop, then killed
 * if it does not. Rendering never changes the Project. If OpenCut stops while a job is
 * running, the job goes back to the queue and starts again from the beginning on the
 * next launch: rendering is repeatable and the output is written to a scratch folder
 * first, so nothing partial is ever left in the export folder.
 */

export const RENDER_SERVICE_ERROR_CODES = {
  renderNotFound: "RENDER_NOT_FOUND",
  notReady: "RENDER_NOT_READY",
  outputExists: RENDER_ERROR_CODES.outputExists,
  finished: "RENDER_ALREADY_FINISHED",
} as const;

const ACTIVE = ["preparing", "rendering", "verifying"] as const;
const DEFAULT_TIMEOUT_MS = 4 * 60 * 60 * 1_000;
/** Progress is stored at most this often unless the phase changes. */
const PROGRESS_WRITE_INTERVAL_MS = 500;

export interface RenderJobServiceOptions {
  readonly storage: ProjectStoreDatabase;
  readonly publisher: OutboxPublisher;
  readonly projects: ProjectService;
  readonly launcher: RenderWorkerLauncher;
  readonly mediaRoots: readonly string[];
  readonly timeoutMs?: number;
  readonly now?: () => Date;
  readonly createId?: () => string;
  readonly logger?: LocalServiceLogger;
}

function idFromKey(projectId: string, key: string): string {
  return `render-${createHash("sha256").update(`${projectId}\u0000${key}`).digest("hex").slice(0, 24)}`;
}

interface Active {
  readonly run: RenderWorkerRun;
  readonly done: Promise<void>;
  readonly workDirectory: string;
  renderingStartedAt: number | null;
  lastWriteAt: number;
  lastPhase: string;
}

export class RenderJobService {
  readonly #storage: ProjectStoreDatabase;
  readonly #repository: RenderJobRepository;
  readonly #outbox: OutboxRepository;
  readonly #publisher: OutboxPublisher;
  readonly #projects: ProjectService;
  readonly #launcher: RenderWorkerLauncher;
  readonly #mediaRoots: readonly string[];
  readonly #timeoutMs: number;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #logger: LocalServiceLogger | undefined;
  readonly #active = new Map<string, Active>();
  #closing = false;

  public constructor(options: RenderJobServiceOptions) {
    this.#storage = options.storage;
    this.#repository = new RenderJobRepository(options.storage.database);
    this.#outbox = new OutboxRepository(options.storage.database);
    this.#publisher = options.publisher;
    this.#projects = options.projects;
    this.#launcher = options.launcher;
    this.#mediaRoots = options.mediaRoots;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
    this.#logger = options.logger;
  }

  /** Puts jobs an earlier run left active back in the queue, then starts the queue. */
  public start(): void {
    for (const row of this.#repository.listByStatus(ACTIVE)) {
      const job = this.#parse(row);
      this.#transaction(() =>
        this.#write(job, { status: "queued", progress: this.#queuedProgress() }),
      );
    }
    this.#schedule();
  }

  public async close(): Promise<void> {
    this.#closing = true;
    const active = [...this.#active.values()];
    for (const item of active) item.run.cancel();
    await Promise.all(active.map((item) => item.done));
  }

  /** Resolves when no job is running and none is waiting. For tests. */
  public async whenIdle(): Promise<void> {
    while (this.#active.size > 0) {
      await Promise.all([...this.#active.values()].map((item) => item.done));
    }
  }

  public list(projectId: string): RenderJobV1[] {
    this.#projects.loadProject(projectId);
    return this.#repository.list(projectId).map((row) => this.#parse(row));
  }

  public get(projectId: string, renderId: string): RenderJobV1 {
    this.#projects.loadProject(projectId);
    return this.#parse(this.#require(projectId, renderId));
  }

  /** What each preset produces and where exports are written (Requirement 8.1). */
  public exportOptions(projectId: string): ExportOptionsResponseV1 {
    this.#projects.loadProject(projectId);
    return {
      presets: Object.values(EXPORT_PRESETS).map((preset) => ({
        id: preset.id,
        name: preset.name,
        aspectRatio: preset.aspectRatio,
        width: preset.width,
        height: preset.height,
        fps: preset.fps,
        format: "MP4",
        videoCodec: "H.264",
        audioCodec: "AAC",
        summary: preset.summary,
      })),
      destinationFolder: projectDirectoryPathsFor(this.#storage.paths, projectId).renderOutputRoot,
    };
  }

  /** File name of a completed export, or undefined. */
  public completedFileName(projectId: string, renderId: string): string | undefined {
    const row = this.#repository.get(renderId);
    if (row?.projectId !== projectId) return undefined;
    const job = this.#parse(row);
    return job.status === "completed" ? job.fileName : undefined;
  }

  /** The finished file of a completed job, for download. */
  public outputPath(projectId: string, renderId: string): string {
    const job = this.get(projectId, renderId);
    if (job.status !== "completed" || job.outputUri === null) {
      throw new ServiceError(
        409,
        RENDER_SERVICE_ERROR_CODES.notReady,
        "This export has not finished.",
      );
    }
    const directories = projectDirectoryPathsFor(this.#storage.paths, projectId);
    return join(directories.renderOutputRoot, job.fileName);
  }

  public create(
    projectId: string,
    body: CreateRenderRequestV1,
  ): { status: number; body: { render: RenderJobV1 }; replayed: boolean } {
    const snapshot = this.#projects.loadProject(projectId);
    const id = idFromKey(projectId, body.idempotencyKey);
    const replay = this.#repository.get(id);
    if (replay !== undefined)
      return { status: 200, body: { render: this.#parse(replay) }, replayed: true };
    if (body.projectRevision !== snapshot.revision) {
      throw new ServiceError(
        409,
        SERVICE_ERROR_CODES.revisionConflict,
        "The project changed. Reload it and start the export again.",
        { currentRevision: snapshot.revision },
      );
    }
    const directories = projectDirectoryPathsFor(this.#storage.paths, projectId);
    const stillAtUs = body.stillAtUs ?? null;
    const extension = stillAtUs === null ? ".mp4" : ".png";
    const base =
      body.fileName ??
      defaultRenderFileName(snapshot.name, body.preset, snapshot.revision, stillAtUs);
    const fileName = base.toLowerCase().endsWith(extension) ? base : `${base}${extension}`;
    const outputPath = join(directories.renderOutputRoot, fileName);
    const taken = this.#repository.list(projectId).some((row) => {
      const job = this.#parse(row);
      return job.fileName === fileName && job.status !== "failed" && job.status !== "cancelled";
    });
    if (taken || existsSync(outputPath)) {
      throw new ServiceError(
        409,
        RENDER_SERVICE_ERROR_CODES.outputExists,
        RENDER_ERROR_MESSAGES[RENDER_ERROR_CODES.outputExists] ??
          "A file with that name already exists.",
      );
    }

    // A chapter as a short: the version cut to the range, as a video of its own.
    const range = body.range ?? null;
    const variant = snapshot.variants[body.variantId];
    if (range !== null && variant !== undefined) {
      if (range.startUs >= variant.durationUs || range.endUs - range.startUs < 1_000_000) {
        throw new ServiceError(
          422,
          SERVICE_ERROR_CODES.invalidRequest,
          "That part of the version is empty or shorter than a second.",
        );
      }
    }
    const source =
      range === null || variant === undefined
        ? snapshot
        : cropVariantToRange(snapshot, body.variantId, {
            startUs: range.startUs,
            endUs: Math.min(range.endUs, variant.durationUs),
          });

    let graph: RenderGraph;
    try {
      graph = compileRenderGraph(source, {
        variantId: body.variantId,
        preset: body.preset,
        outputPath,
        renderRoot: directories.renderOutputRoot,
        ...(stillAtUs === null ? {} : { stillAtUs }),
        ...(body.burnCaptions === false ? { burnCaptions: false } : {}),
      });
    } catch (error) {
      if (!(error instanceof RenderGraphError)) throw error;
      throw new ServiceError(
        422,
        RENDER_SERVICE_ERROR_CODES.notReady,
        error.issues.map((issue) => issue.message).join(" "),
        {
          details: {
            issues: error.issues.map((issue) => ({
              code: issue.code,
              message: issue.message,
              clipId: issue.clipId ?? null,
            })),
          } as JsonValue,
        },
      );
    }

    const at = this.#timestamp();
    const job = RenderJobV1Schema.parse({
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      kind: "render",
      id,
      projectId,
      projectRevision: snapshot.revision,
      variantId: body.variantId,
      preset: body.preset,
      status: "queued",
      progress: this.#queuedProgress(),
      fileName,
      durationUs: graph.durationUs,
      ...(stillAtUs === null ? {} : { stillAtUs }),
      ...(body.burnCaptions === false ? { burnCaptions: false } : {}),
      ...(range === null ? {} : { range }),
      outputUri: null,
      outputSizeBytes: null,
      errorCode: null,
      errorMessage: null,
      createdAt: at,
      updatedAt: at,
    });
    this.#transaction(() => {
      this.#repository.insert({
        jobId: id,
        projectId,
        status: job.status,
        jobJson: JSON.stringify(job),
        graphJson: JSON.stringify(graph),
        createdAt: at,
        updatedAt: at,
      });
      this.#appendEvent(job);
    });
    this.#schedule();
    return { status: 201, body: { render: this.get(projectId, id) }, replayed: false };
  }

  public cancel(projectId: string, renderId: string): RenderJobV1 {
    this.#projects.loadProject(projectId);
    const job = this.#parse(this.#require(projectId, renderId));
    if (job.status === "cancelled") return job;
    if (job.status === "completed" || job.status === "failed") {
      throw new ServiceError(
        409,
        RENDER_SERVICE_ERROR_CODES.finished,
        "This export has already finished.",
      );
    }
    if (job.status === "queued") {
      this.#transaction(() =>
        this.#write(job, {
          status: "cancelled",
          progress: { ...job.progress, phase: "cancelled" },
        }),
      );
    } else {
      this.#active.get(renderId)?.run.cancel();
    }
    return this.get(projectId, renderId);
  }

  #schedule(): void {
    if (this.#closing || this.#active.size > 0) return;
    const next = this.#repository.listByStatus(["queued"])[0];
    if (next !== undefined) this.#launch(next);
  }

  #launch(row: RenderJobRow): void {
    const job = this.#parse(row);
    const graph = RenderGraphSchema.parse(JSON.parse(row.graphJson));
    const directories = projectDirectoryPathsFor(this.#storage.paths, job.projectId);
    const workDirectory = join(
      directories.temporaryRoot,
      "renders",
      `${job.id}-${this.#createId()}`,
    );
    this.#transaction(() =>
      this.#write(job, {
        status: "preparing",
        progress: {
          percent: 0,
          phase: "preparing",
          processedDurationUs: null,
          estimatedCompletionAt: null,
        },
        errorCode: null,
        errorMessage: null,
      }),
    );
    const run = this.#launcher.launch(
      {
        protocolVersion: 1,
        jobId: job.id,
        projectId: job.projectId,
        graph,
        directories: {
          projectRoot: directories.projectRoot,
          temporaryRoot: directories.temporaryRoot,
          renderOutputRoot: directories.renderOutputRoot,
        },
        mediaRoots: [...this.#mediaRoots],
        workDirectory,
        timeoutMs: this.#timeoutMs,
      },
      (progress) => this.#onProgress(job.id, progress),
    );
    const active: Active = {
      run,
      workDirectory,
      renderingStartedAt: null,
      lastWriteAt: 0,
      lastPhase: "preparing",
      done: run.outcome.then(
        (outcome) => this.#finish(job.id, outcome, workDirectory),
        (error: unknown) => {
          this.#logger?.error("A render job ended unexpectedly", {
            renderId: job.id,
            error: error instanceof Error ? error.name : "unknown",
          });
        },
      ),
    };
    this.#active.set(job.id, active);
  }

  #onProgress(jobId: string, progress: RenderWorkerProgress): void {
    const active = this.#active.get(jobId);
    const row = this.#repository.get(jobId);
    if (active === undefined || row === undefined) return;
    const now = this.#now().getTime();
    if (progress.phase === "rendering" && active.renderingStartedAt === null)
      active.renderingStartedAt = now;
    const phaseChanged = progress.phase !== active.lastPhase;
    if (
      !phaseChanged &&
      now - active.lastWriteAt < PROGRESS_WRITE_INTERVAL_MS &&
      progress.percent < 100
    )
      return;
    active.lastWriteAt = now;
    active.lastPhase = progress.phase;
    const job = this.#parse(row);
    if (!ACTIVE.includes(job.status as (typeof ACTIVE)[number])) return;
    let estimatedCompletionAt: string | null = null;
    if (
      progress.phase === "rendering" &&
      active.renderingStartedAt !== null &&
      progress.processedDurationUs !== null &&
      progress.processedDurationUs > 0
    ) {
      const elapsed = now - active.renderingStartedAt;
      const remaining =
        (elapsed * (job.durationUs - progress.processedDurationUs)) / progress.processedDurationUs;
      estimatedCompletionAt = new Date(now + Math.max(0, remaining)).toISOString();
    }
    this.#transaction(() =>
      this.#write(job, {
        status: progress.phase,
        progress: {
          percent: Math.round(progress.percent * 10) / 10,
          phase: progress.phase,
          processedDurationUs: progress.processedDurationUs,
          estimatedCompletionAt,
        },
      }),
    );
  }

  async #finish(jobId: string, outcome: RenderWorkerOutcome, workDirectory: string): Promise<void> {
    // The worker removes its scratch folder; this also covers a crashed or killed worker.
    await rm(workDirectory, { recursive: true, force: true }).catch(() => undefined);
    const row = this.#repository.get(jobId);
    this.#active.delete(jobId);
    if (row !== undefined) {
      const job = this.#parse(row);
      this.#transaction(() => {
        if (this.#closing && outcome.status !== "completed") {
          // Interrupted by shutdown: run again on the next launch.
          this.#write(job, { status: "queued", progress: this.#queuedProgress() });
        } else if (outcome.status === "completed") {
          this.#write(job, {
            status: "completed",
            progress: {
              percent: 100,
              phase: "completed",
              processedDurationUs: job.durationUs,
              estimatedCompletionAt: null,
            },
            outputUri: pathToFileURL(outcome.output.path).href,
            outputSizeBytes: outcome.output.sizeBytes,
          });
        } else if (outcome.status === "cancelled") {
          this.#write(job, {
            status: "cancelled",
            progress: { ...job.progress, phase: "cancelled", estimatedCompletionAt: null },
          });
        } else {
          this.#write(job, {
            status: "failed",
            progress: { ...job.progress, phase: "failed", estimatedCompletionAt: null },
            errorCode: outcome.error.code,
            errorMessage: outcome.error.message,
          });
        }
      });
    }
    this.#schedule();
  }

  #queuedProgress(): RenderJobV1["progress"] {
    return { percent: 0, phase: "queued", processedDurationUs: null, estimatedCompletionAt: null };
  }

  #write(job: RenderJobV1, changes: Partial<RenderJobV1>): RenderJobV1 {
    const next = RenderJobV1Schema.parse({ ...job, ...changes, updatedAt: this.#timestamp() });
    this.#repository.update(next.id, next.status, JSON.stringify(next), next.updatedAt);
    this.#appendEvent(next);
    return next;
  }

  #require(projectId: string, renderId: string): RenderJobRow {
    const row = this.#repository.get(renderId);
    if (row?.projectId !== projectId) {
      throw new ServiceError(
        404,
        RENDER_SERVICE_ERROR_CODES.renderNotFound,
        "The export does not exist.",
      );
    }
    return row;
  }

  #parse(row: RenderJobRow): RenderJobV1 {
    return RenderJobV1Schema.parse(JSON.parse(row.jobJson));
  }

  #appendEvent(job: RenderJobV1): void {
    appendProjectEvents(this.#outbox, this.#createId, job.projectId, job.updatedAt, [
      { type: "job.changed", payload: job },
    ]);
  }

  #transaction<T>(work: () => T): T {
    const result = runInTransaction(this.#storage.database, work);
    this.#publisher.drain();
    return result;
  }

  #timestamp(): string {
    return this.#now().toISOString();
  }
}
