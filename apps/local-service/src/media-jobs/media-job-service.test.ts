import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
  CONTRACT_SCHEMA_VERSION,
  WebSocketEventV1Schema,
  type MediaJobV1,
  type ProjectSnapshotV1,
} from "@opencut/contracts";
import { createMediaProcessAdapters, MEDIA_PROCESS_ERROR_CODES } from "@opencut/media-process";
import type {
  MediaWorkerJob,
  MediaWorkerLauncher,
  MediaWorkerOutcome,
  MediaWorkerProgress,
} from "@opencut/media-worker";
import {
  openProjectStoreDatabase,
  type ProjectStoreDatabase,
} from "@opencut/project-store/database";
import { ProjectRepository } from "@opencut/project-store/repository";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createFakeSpawn } from "../../../../packages/media-process/src/testing/fake-spawn.js";
import { FakeClock } from "../../../../packages/test-fixtures/src/fake-clock.js";
import { OutboxPublisher } from "../projects/event-publisher.js";
import { ProjectService } from "../projects/project-service.js";
import {
  MEDIA_JOB_ERROR_CODES,
  MediaJobService,
  type MediaJobServiceOptions,
} from "./media-job-service.js";

const START_MS = Date.parse("2024-01-01T00:00:00.000Z");

/** A worker run the test finishes explicitly. */
class FakeRun {
  public cancelled = false;
  public readonly outcome: Promise<MediaWorkerOutcome>;
  #resolve: (outcome: MediaWorkerOutcome) => void = () => undefined;

  public constructor(
    public readonly job: MediaWorkerJob,
    private readonly onProgress: (progress: MediaWorkerProgress) => void,
    private readonly cancelImmediately: boolean,
  ) {
    this.outcome = new Promise((resolve) => {
      this.#resolve = resolve;
    });
  }

  public progress(percent: number, phase = "transcoding"): void {
    this.onProgress({ percent, processedDurationUs: null, phase });
  }

  public finish(outcome: MediaWorkerOutcome): void {
    this.#resolve(outcome);
  }

  public complete(): void {
    this.finish({
      status: "completed",
      output: {
        uri: `file:///${this.job.outputPath.replaceAll("\\", "/")}`,
        mimeType: "video/mp4",
        sizeBytes: 10,
        width: 1280,
        height: 720,
        durationUs: this.job.sourceDurationUs,
      },
    });
  }

  public fail(code: string): void {
    this.finish({ status: "failed", error: { code, message: `simulated ${code}`, details: null } });
  }

  public cancel(): void {
    this.cancelled = true;
    if (this.cancelImmediately) this.finish({ status: "cancelled" });
  }
}

class FakeLauncher implements MediaWorkerLauncher {
  public readonly runs: FakeRun[] = [];
  public cancelImmediately = true;

  public launch(job: MediaWorkerJob, onProgress: (progress: MediaWorkerProgress) => void) {
    const run = new FakeRun(job, onProgress, this.cancelImmediately);
    this.runs.push(run);
    return run;
  }

  public last(): FakeRun {
    const run = this.runs.at(-1);
    if (run === undefined) throw new Error("No worker was launched.");
    return run;
  }
}

function videoProbe(width: number, height: number) {
  return {
    streams: [
      { index: 0, codec_type: "video", codec_name: "h264", width, height, avg_frame_rate: "30/1" },
      { index: 1, codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2 },
    ],
    format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "10.000000" },
  };
}

let workspace: string;
let mediaRoot: string;
let storage: ProjectStoreDatabase;
let clock: FakeClock;
let publisher: OutboxPublisher;
let projects: ProjectService;
let launcher: FakeLauncher;
let jobs: MediaJobService | undefined;
let ids = 0;
const opened: ProjectStoreDatabase[] = [];

const nextId = (): string => `id-${String(++ids).padStart(4, "0")}`;
const now = (): Date => new Date(clock.now());

async function openStorage(): Promise<ProjectStoreDatabase> {
  const database = await openProjectStoreDatabase(join(workspace, "data"));
  opened.push(database);
  return database;
}

function createJobService(overrides: Partial<MediaJobServiceOptions> = {}): MediaJobService {
  jobs = new MediaJobService({
    storage,
    publisher,
    projects,
    launcher,
    mediaRoots: [mediaRoot],
    timers: clock,
    now,
    createId: nextId,
    ...overrides,
  });
  return jobs;
}

async function setup(database?: ProjectStoreDatabase): Promise<void> {
  storage = database ?? (await openStorage());
  publisher = new OutboxPublisher(storage.database, { now });
  launcher = new FakeLauncher();
  const binRoot = join(workspace, "bin");
  const ffprobePath = join(binRoot, process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
  const fake = createFakeSpawn((child, call) => {
    const name = basename(call.args.at(-1)?.replace(/^file:/, "") ?? "");
    const [, width, height] = /^(\d+)x(\d+)\.mp4$/.exec(name) ?? [];
    child.stdout.write(JSON.stringify(videoProbe(Number(width), Number(height))));
    void child.exit(0);
  });
  projects = new ProjectService({
    storage,
    publisher,
    now,
    createId: nextId,
    assetImport: {
      media: createMediaProcessAdapters({
        ffprobePath,
        environment: { PATH: binRoot },
        spawn: fake.spawn,
      }),
      mediaRoots: [mediaRoot],
    },
    onAssetsImported: (projectId, assets) => jobs?.enqueueDerivedMedia(projectId, assets),
  });
}

async function createProjectWithVideos(...sizes: string[]): Promise<ProjectSnapshotV1> {
  const created = await projects.createProject(
    { schemaVersion: CONTRACT_SCHEMA_VERSION, name: "Lesson", autosaveInactivityMs: 60_000 },
    nextId(),
  );
  const paths = await Promise.all(
    sizes.map(async (size) => {
      const path = join(mediaRoot, `${size}.mp4`);
      await writeFile(path, `video ${size}`);
      return path;
    }),
  );
  await projects.importAssets(created.body.snapshot.projectId, {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    sourceUris: paths,
    idempotencyKey: nextId(),
  });
  return projects.loadProject(created.body.snapshot.projectId);
}

function jobList(projectId: string): MediaJobV1[] {
  return jobs?.list(projectId) ?? [];
}

function jobEvents(projectId: string): MediaJobV1[] {
  return (
    storage.database
      .prepare("SELECT event_json FROM outbox_events WHERE project_id = ? ORDER BY sequence")
      .all(projectId) as { event_json: string }[]
  )
    .map((row) => WebSocketEventV1Schema.parse(JSON.parse(row.event_json)))
    .flatMap((event) =>
      event.type === "job.changed" && event.payload.kind === "media" ? [event.payload] : [],
    );
}

/** Waits until reported worker results (and their filesystem cleanup) are recorded. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve));
  await jobs?.whenSettled();
}

function action(key: string) {
  return { schemaVersion: CONTRACT_SCHEMA_VERSION, idempotencyKey: key };
}

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-media-jobs-")));
  mediaRoot = join(workspace, "media");
  await mkdir(mediaRoot, { recursive: true });
  await mkdir(join(workspace, "bin"), { recursive: true });
  const ffprobe = join(workspace, "bin", process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
  await writeFile(ffprobe, "not a real executable");
  await chmod(ffprobe, 0o755);
  clock = new FakeClock(START_MS);
  ids = 0;
  jobs = undefined;
  await setup();
});

afterEach(async () => {
  for (const run of launcher.runs) run.finish({ status: "cancelled" });
  await jobs?.close();
  for (const database of opened.splice(0)) {
    if (database.database.isOpen) database.database.close();
  }
  await rm(workspace, { recursive: true, force: true });
});

describe("queueing and running", () => {
  it("queues derived media after import and runs one job at a time, oldest first", async () => {
    const service = createJobService();
    await service.start();
    const project = await createProjectWithVideos("1920x1080", "1280x720");

    const queued = jobList(project.projectId);
    expect(queued.map(({ operation, status }) => [operation, status])).toEqual([
      ["proxy", "running"],
      ["thumbnail", "queued"],
      ["waveform", "queued"],
      ["thumbnail", "queued"],
      ["waveform", "queued"],
    ]);
    expect(launcher.runs).toHaveLength(1);
    const [run] = launcher.runs;
    const directories = join(workspace, "data", "projects", project.projectId);
    expect(run?.job).toMatchObject({
      settings: { operation: "proxy", width: 1280, height: 720 },
      sourceDurationUs: 10_000_000,
      mediaRoots: [mediaRoot],
    });
    expect(run?.job.inputPath).toMatch(/^file:/);
    expect(run?.job.outputPath.startsWith(join(directories, "proxies"))).toBe(true);
    expect(run?.job.workDirectory.startsWith(join(directories, "temporary", "media-jobs"))).toBe(
      true,
    );

    run?.complete();
    await settle();

    expect(launcher.runs).toHaveLength(2);
    expect(launcher.last().job.settings.operation).toBe("thumbnail");
  });

  it("commits a completed proxy and its descriptor in one Project revision with events", async () => {
    const service = createJobService();
    await service.start();
    const project = await createProjectWithVideos("1920x1080");
    const assetId = Object.keys(project.assets)[0] ?? "";
    const run = launcher.last();

    run.complete();
    await settle();

    const proxyJob = jobList(project.projectId).find((job) => job.operation === "proxy");
    expect(proxyJob).toMatchObject({
      status: "completed",
      attempt: 1,
      progress: { percent: 100, phase: "completed" },
      output: { mimeType: "video/mp4", sizeBytes: 10 },
      errorCode: null,
    });
    const after = projects.loadProject(project.projectId);
    expect(after.revision).toBe(project.revision + 1);
    expect(after.assets[assetId]).toEqual({
      ...project.assets[assetId],
      proxy: {
        uri: proxyJob?.output?.uri,
        width: 1280,
        height: 720,
        codec: "h264",
        status: "ready",
      },
    });
    const log = new ProjectRepository(storage.database).listCommands(project.projectId);
    expect(log.at(-1)).toMatchObject({
      operation: "update_asset_proxy",
      revision: after.revision,
      historyCursor: after.history.cursor,
    });
    expect(JSON.parse(log.at(-1)?.envelopeJson ?? "{}")).toEqual({
      assetId,
      proxy: after.assets[assetId]?.proxy,
    });
    expect(
      jobEvents(project.projectId)
        .filter((job) => job.id === proxyJob?.id)
        .at(-1),
    ).toEqual(proxyJob);
  });

  it("persists throttled progress: at most one update per interval unless the phase changes", async () => {
    const service = createJobService({ progressIntervalMs: 500 });
    await service.start();
    const project = await createProjectWithVideos("1920x1080");
    const run = launcher.last();
    const progressOf = () =>
      jobEvents(project.projectId)
        .filter((job) => job.operation === "proxy" && job.status === "running")
        .map((job) => [job.progress.percent, job.progress.phase]);

    clock.advanceBy(500);
    run.progress(10);
    clock.advanceBy(100);
    run.progress(20);
    run.progress(20, "transcoding");
    clock.advanceBy(400);
    run.progress(30);
    run.progress(31, "finalizing");

    expect(progressOf()).toEqual([
      [0, "starting"],
      [10, "transcoding"],
      [30, "transcoding"],
      [31, "finalizing"],
    ]);
    expect(jobList(project.projectId)[0]?.progress).toMatchObject({ percent: 31 });
  });
});

describe("retry and failure", () => {
  it("logs why a media worker stopped unexpectedly", async () => {
    const warn = vi.fn();
    const logger = { info: vi.fn(), warn, error: vi.fn() };
    const service = createJobService({ concurrency: 1, logger });
    await service.start();
    await createProjectWithVideos("1920x1080");

    launcher.last().finish({
      status: "failed",
      error: {
        code: "MEDIA_WORKER_CRASHED",
        message: "The media worker stopped unexpectedly before finishing the job.",
        details: { exitCode: 3, signal: null, stderr: "out of memory" },
      },
    });
    await settle();

    expect(warn).toHaveBeenCalledWith("A media worker stopped unexpectedly", {
      operation: "proxy",
      attempt: 1,
      details: { exitCode: 3, signal: null, stderr: "out of memory" },
    });
  });

  it("retries transient failures with exponential backoff, then records a failed proxy", async () => {
    const service = createJobService({ concurrency: 1, retryBaseDelayMs: 2_000 });
    await service.start();
    const project = await createProjectWithVideos("1920x1080");
    const assetId = Object.keys(project.assets)[0] ?? "";

    launcher.last().fail("MEDIA_WORKER_CRASHED");
    await settle();
    let proxy = jobList(project.projectId)[0];
    expect(proxy).toMatchObject({
      status: "queued",
      attempt: 1,
      errorCode: "MEDIA_WORKER_CRASHED",
      progress: { phase: "waiting_to_retry" },
      nextAttemptAt: new Date(START_MS + 2_000).toISOString(),
    });
    // The waiting retry does not block the rest of the queue.
    expect(launcher.last().job.settings.operation).toBe("thumbnail");
    launcher.last().complete();
    await settle();
    launcher.last().complete();
    await settle();
    expect(launcher.runs).toHaveLength(3);

    clock.advanceBy(1_999);
    expect(launcher.runs).toHaveLength(3);
    clock.advanceBy(1);
    expect(launcher.runs).toHaveLength(4);
    launcher.last().fail(MEDIA_PROCESS_ERROR_CODES.timeout);
    await settle();
    proxy = jobList(project.projectId)[0];
    expect(proxy).toMatchObject({ status: "queued", attempt: 2 });
    expect(proxy?.nextAttemptAt).toBe(new Date(clock.now() + 4_000).toISOString());

    clock.advanceBy(4_000);
    launcher.last().fail("MEDIA_WORKER_CRASHED");
    await settle();

    proxy = jobList(project.projectId)[0];
    expect(proxy).toMatchObject({
      status: "failed",
      attempt: 3,
      errorCode: "MEDIA_WORKER_CRASHED",
    });
    const asset = projects.loadProject(project.projectId).assets[assetId];
    expect(asset?.proxy).toMatchObject({ status: "failed", width: 1280, height: 720 });
    expect({ ...asset, proxy: null }).toEqual(project.assets[assetId]);
  });

  it("fails permanent errors on the first attempt, and manual retry grants new attempts", async () => {
    const service = createJobService();
    await service.start();
    const project = await createProjectWithVideos("1280x720");
    const thumbnail = jobList(project.projectId)[0];

    launcher.last().fail(MEDIA_PROCESS_ERROR_CODES.binaryMissing);
    await settle();
    expect(jobList(project.projectId)[0]).toMatchObject({
      status: "failed",
      attempt: 1,
      maxAttempts: 3,
      errorCode: MEDIA_PROCESS_ERROR_CODES.binaryMissing,
    });

    const retried = service.retry(project.projectId, thumbnail?.id ?? "", action("retry-1"));
    expect(retried).toMatchObject({
      status: 200,
      replayed: false,
      body: { job: { status: "queued", attempt: 1, maxAttempts: 4, errorCode: null } },
    });
    expect(service.retry(project.projectId, thumbnail?.id ?? "", action("retry-1")).replayed).toBe(
      true,
    );
    await settle();
    expect(() => service.retry(project.projectId, thumbnail?.id ?? "", action("retry-2"))).toThrow(
      expect.objectContaining({ code: MEDIA_JOB_ERROR_CODES.notRetryable }),
    );
    expect(() => service.retry(project.projectId, "missing", action("retry-3"))).toThrow(
      expect.objectContaining({ code: MEDIA_JOB_ERROR_CODES.notFound }),
    );
  });

  it("fails a job whose worker crashes and keeps the queue moving", async () => {
    const service = createJobService({ maxAttempts: 1 });
    await service.start();
    const project = await createProjectWithVideos("1280x720");

    launcher.last().fail("MEDIA_WORKER_CRASHED");
    await settle();

    expect(jobList(project.projectId).map((job) => job.status)).toEqual(["failed", "running"]);
    expect(launcher.runs).toHaveLength(2);
  });
});

describe("cancellation", () => {
  it("cancels queued jobs at once and running jobs through the worker, removing partial output", async () => {
    launcher.cancelImmediately = false;
    const service = createJobService();
    await service.start();
    const project = await createProjectWithVideos("1920x1080");
    const [proxy, thumbnail] = jobList(project.projectId);
    const run = launcher.last();
    await mkdir(run.job.workDirectory, { recursive: true });
    await writeFile(join(run.job.workDirectory, "output.partial.mp4"), "partial");

    const queuedCancel = service.cancel(project.projectId, thumbnail?.id ?? "", action("c-1"));
    expect(queuedCancel).toMatchObject({ status: 200, body: { job: { status: "cancelled" } } });

    const runningCancel = service.cancel(project.projectId, proxy?.id ?? "", action("c-2"));
    expect(runningCancel).toMatchObject({
      status: 202,
      body: { job: { status: "running", progress: { phase: "cancelling" } } },
    });
    expect(run.cancelled).toBe(true);
    // A failure reported while stopping still ends as cancelled.
    run.fail(MEDIA_PROCESS_ERROR_CODES.nonZeroExit);
    await settle();

    expect(
      jobList(project.projectId)
        .slice(0, 2)
        .map((job) => job.status),
    ).toEqual(["cancelled", "cancelled"]);
    expect(existsSync(run.job.workDirectory)).toBe(false);
    expect(projects.loadProject(project.projectId).revision).toBe(project.revision);
    expect(launcher.runs.map((r) => r.job.settings.operation)).toEqual(["proxy", "waveform"]);

    expect(service.cancel(project.projectId, proxy?.id ?? "", action("c-3")).status).toBe(200);
    launcher.last().complete();
    await settle();
    const waveform = jobList(project.projectId)[2];
    expect(() => service.cancel(project.projectId, waveform?.id ?? "", action("c-4"))).toThrow(
      expect.objectContaining({ code: MEDIA_JOB_ERROR_CODES.notCancellable }),
    );
    expect(() => service.cancel(project.projectId, waveform?.id ?? "", action("c-1"))).toThrow(
      expect.objectContaining({ code: "IDEMPOTENCY_KEY_CONFLICT" }),
    );
  });
});

describe("restart recovery", () => {
  it("re-queues jobs a crash left running, fails exhausted ones, and cancels requested ones", async () => {
    launcher.cancelImmediately = false;
    const first = createJobService({ concurrency: 3, maxAttempts: 2 });
    await first.start();
    const project = await createProjectWithVideos("1920x1080");
    const [proxy, thumbnail, waveform] = jobList(project.projectId);
    // Simulate an exhausted job and a requested cancellation before the crash.
    storage.database
      .prepare("UPDATE media_jobs SET attempt = 2 WHERE job_id = ?")
      .run(thumbnail?.id ?? "");
    first.cancel(project.projectId, waveform?.id ?? "", action("cancel-before-crash"));
    const leftover = launcher.runs[0]?.job.workDirectory ?? "";
    await mkdir(leftover, { recursive: true });

    // The process "crashes": nothing is closed. A new service opens the same database.
    jobs = undefined;
    await setup(storage);
    const second = createJobService({ concurrency: 3, maxAttempts: 2 });
    await second.start();

    const recovered = second.list(project.projectId);
    expect(recovered.find((job) => job.id === proxy?.id)).toMatchObject({
      status: "running",
      attempt: 2,
      errorCode: MEDIA_JOB_ERROR_CODES.interrupted,
    });
    expect(recovered.find((job) => job.id === thumbnail?.id)).toMatchObject({
      status: "failed",
      attempt: 2,
      errorCode: MEDIA_JOB_ERROR_CODES.interrupted,
    });
    expect(recovered.find((job) => job.id === waveform?.id)?.status).toBe("cancelled");
    expect(existsSync(leftover)).toBe(false);
    expect(launcher.runs.map((run) => run.job.jobId)).toEqual([proxy?.id]);
  });

  it("re-queues running jobs on graceful close without consuming an attempt", async () => {
    const service = createJobService();
    await service.start();
    const project = await createProjectWithVideos("1920x1080");
    const run = launcher.last();

    await service.close();

    expect(run.cancelled).toBe(true);
    expect(jobList(project.projectId)[0]).toMatchObject({
      status: "queued",
      attempt: 0,
      errorCode: null,
    });
    expect(() => service.cancel(project.projectId, "x", action("late"))).toThrow(
      expect.objectContaining({ code: "SERVICE_SHUTTING_DOWN" }),
    );
  });
});
