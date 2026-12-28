import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONTRACT_SCHEMA_VERSION,
  MediaJobListResponseV1Schema,
  MediaJobResponseV1Schema,
  StructuredErrorSchema,
  type MediaJobV1,
  type ProjectSnapshotV1,
} from "@opencut/contracts";
import { createMediaProcessAdapters, MEDIA_PROCESS_ERROR_CODES } from "@opencut/media-process";
import { createForkedMediaWorkerLauncher, type MediaWorkerLauncher } from "@opencut/media-worker";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { createFakeSpawn } from "../../../../packages/media-process/src/testing/fake-spawn.js";
import { createInProcessMediaWorkerLauncher } from "../../../../workers/media-worker/src/testing/in-process-launcher.js";
import { ProjectSnapshotResponseSchema } from "../../../editor-web/src/api/responses.js";
import { startProjectService, type ProjectApi } from "../projects/project-api.js";
import type { LocalServiceHandle } from "../server.js";

const SOURCE_BYTES = "original 1080p lecture bytes";

const VIDEO_PROBE = {
  streams: [
    {
      index: 0,
      codec_type: "video",
      codec_name: "h264",
      width: 1920,
      height: 1080,
      avg_frame_rate: "30/1",
    },
    { index: 1, codec_type: "audio", codec_name: "aac", sample_rate: "48000", channels: 2 },
  ],
  format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "10.000000" },
};

let workspace: string;
let dataRoot: string;
let mediaRoot: string;
let binRoot: string;
let ffmpegPath: string;
let ffprobePath: string;
const running: { handle: LocalServiceHandle; api: ProjectApi }[] = [];

async function fakeExecutable(tool: string): Promise<string> {
  const path = join(binRoot, process.platform === "win32" ? `${tool}.exe` : tool);
  await writeFile(path, "not a real executable");
  await chmod(path, 0o755);
  return path;
}

/** Fake ffprobe reports a 1080p video; fake ffmpeg writes its output and reports progress. */
function fakeMedia() {
  const fake = createFakeSpawn((child, call) => {
    if (call.command === ffprobePath) {
      child.stdout.write(JSON.stringify(VIDEO_PROBE));
      void child.exit(0);
      return;
    }
    void (async () => {
      if (call.args.includes("-progress")) {
        child.stdout.write("out_time_us=5000000\nprogress=continue\n");
      }
      await writeFile((call.args.at(-1) ?? "").replace(/^file:/, ""), "encoded output");
      await child.exit(0);
    })();
  });
  return createMediaProcessAdapters({
    ffmpegPath,
    ffprobePath,
    environment: { PATH: binRoot },
    spawn: fake.spawn,
  });
}

async function start(
  launcher: MediaWorkerLauncher,
  jobMediaRoots?: readonly string[],
): Promise<{ handle: LocalServiceHandle; api: ProjectApi }> {
  const started = await startProjectService(
    { dataRoot },
    {
      assetImport: { media: fakeMedia(), mediaRoots: [mediaRoot] },
      mediaJobs: {
        launcher,
        retryBaseDelayMs: 10,
        ...(jobMediaRoots === undefined ? {} : { mediaRoots: jobMediaRoots }),
      },
    },
  );
  running.push(started);
  return started;
}

interface JsonResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly json: unknown;
}

async function request(
  service: LocalServiceHandle,
  method: "GET" | "POST",
  path: string,
  options: { body?: unknown; key?: string | null; token?: string | null } = {},
): Promise<JsonResponse> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const token = options.token === undefined ? service.sessionToken : options.token;
  if (token !== null) headers.Authorization = `Bearer ${token}`;
  if (options.key !== undefined && options.key !== null) headers["Idempotency-Key"] = options.key;
  const response = await fetch(`${service.origin}${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  return { status: response.status, headers: response.headers, json: await response.json() };
}

function errorCode(response: JsonResponse): string {
  return z.object({ error: StructuredErrorSchema }).parse(response.json).error.code;
}

async function createProjectWithVideo(service: LocalServiceHandle): Promise<ProjectSnapshotV1> {
  const created = await request(service, "POST", "/api/projects", {
    key: "create-project",
    body: { schemaVersion: CONTRACT_SCHEMA_VERSION, name: "Lesson", autosaveInactivityMs: 60_000 },
  });
  const project = ProjectSnapshotResponseSchema.parse(created.json).snapshot;
  const source = join(mediaRoot, "lecture.mp4");
  await writeFile(source, SOURCE_BYTES);
  const imported = await request(service, "POST", `/api/projects/${project.projectId}/assets`, {
    key: "import-video",
    body: {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      sourceUris: [source],
      idempotencyKey: "import-video",
    },
  });
  expect(imported.status).toBe(201);
  return project;
}

async function listJobs(service: LocalServiceHandle, projectId: string): Promise<MediaJobV1[]> {
  const response = await request(service, "GET", `/api/projects/${projectId}/media-jobs`);
  expect(response.status).toBe(200);
  return MediaJobListResponseV1Schema.parse(response.json).jobs;
}

/** Polls until every job has finished. */
async function untilFinished(service: LocalServiceHandle, projectId: string) {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const jobs = await listJobs(service, projectId);
    if (
      jobs.length > 0 &&
      jobs.every((job) => ["completed", "failed", "cancelled"].includes(job.status))
    ) {
      return jobs;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Media jobs did not finish in time.");
}

async function loadProject(service: LocalServiceHandle, projectId: string) {
  const response = await request(service, "GET", `/api/projects/${projectId}`);
  return ProjectSnapshotResponseSchema.parse(response.json).snapshot;
}

function action(key: string) {
  return { schemaVersion: CONTRACT_SCHEMA_VERSION, idempotencyKey: key };
}

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-media-job-api-")));
  dataRoot = join(workspace, "data");
  mediaRoot = join(workspace, "media");
  binRoot = join(workspace, "bin");
  await Promise.all([dataRoot, mediaRoot, binRoot].map((dir) => mkdir(dir, { recursive: true })));
  ffmpegPath = await fakeExecutable("ffmpeg");
  ffprobePath = await fakeExecutable("ffprobe");
});

afterEach(async () => {
  await Promise.all(running.splice(0).map(({ handle }) => handle.close()));
  await rm(workspace, { recursive: true, force: true });
});

describe("media jobs over HTTP", () => {
  it("creates a proxy, thumbnail, and waveform after import and records the proxy on the asset", async () => {
    const { handle } = await start(createInProcessMediaWorkerLauncher(fakeMedia()));
    const project = await createProjectWithVideo(handle);

    const jobs = await untilFinished(handle, project.projectId);

    expect(jobs.map(({ operation, status }) => [operation, status])).toEqual([
      ["proxy", "completed"],
      ["thumbnail", "completed"],
      ["waveform", "completed"],
    ]);
    const projectRoot = join(dataRoot, "projects", project.projectId);
    for (const job of jobs) {
      const output = fileURLToPath(job.output?.uri ?? "file:///missing");
      expect(output.startsWith(join(projectRoot, "proxies", job.assetId))).toBe(true);
      expect(existsSync(output)).toBe(true);
    }
    expect(await readdir(join(projectRoot, "temporary", "media-jobs"))).toEqual([]);
    expect(await readFile(join(mediaRoot, "lecture.mp4"), "utf8")).toBe(SOURCE_BYTES);

    const snapshot = await loadProject(handle, project.projectId);
    const asset = Object.values(snapshot.assets)[0];
    expect(asset?.proxy).toEqual({
      uri: jobs[0]?.output?.uri,
      width: 1280,
      height: 720,
      codec: "h264",
      status: "ready",
    });
    expect(asset?.sourceUri).toMatch(/lecture\.mp4$/);

    const filtered = await request(
      handle,
      "GET",
      `/api/projects/${project.projectId}/media-jobs?assetId=${encodeURIComponent(asset?.id ?? "")}`,
    );
    expect(MediaJobListResponseV1Schema.parse(filtered.json).jobs).toHaveLength(3);
    const none = await request(
      handle,
      "GET",
      `/api/projects/${project.projectId}/media-jobs?assetId=other`,
    );
    expect(MediaJobListResponseV1Schema.parse(none.json).jobs).toEqual([]);
    const duplicated = await request(
      handle,
      "GET",
      `/api/projects/${project.projectId}/media-jobs?assetId=a&assetId=b`,
    );
    expect(duplicated.status).toBe(400);
  });

  it("applies the session token and idempotency conventions to cancel and retry", async () => {
    const { handle } = await start(createInProcessMediaWorkerLauncher(fakeMedia()));
    const project = await createProjectWithVideo(handle);
    const [proxy] = await untilFinished(handle, project.projectId);
    const base = `/api/projects/${project.projectId}/media-jobs`;

    const noToken = await request(handle, "POST", `${base}/${proxy?.id ?? ""}/cancel`, {
      token: null,
      key: "k1",
      body: action("k1"),
    });
    expect(noToken.status).toBe(401);
    const noKey = await request(handle, "POST", `${base}/${proxy?.id ?? ""}/cancel`, {
      body: action("k1"),
    });
    expect(errorCode(noKey)).toBe("IDEMPOTENCY_KEY_REQUIRED");
    const mismatch = await request(handle, "POST", `${base}/${proxy?.id ?? ""}/retry`, {
      key: "header",
      body: action("body"),
    });
    expect(errorCode(mismatch)).toBe("IDEMPOTENCY_KEY_MISMATCH");
    const unknown = await request(handle, "POST", `${base}/no-such-job/retry`, {
      key: "k2",
      body: action("k2"),
    });
    expect([unknown.status, errorCode(unknown)]).toEqual([404, "MEDIA_JOB_NOT_FOUND"]);
    const completed = await request(handle, "POST", `${base}/${proxy?.id ?? ""}/retry`, {
      key: "k3",
      body: action("k3"),
    });
    expect([completed.status, errorCode(completed)]).toEqual([409, "MEDIA_JOB_NOT_RETRYABLE"]);
    const missingProject = await request(handle, "GET", "/api/projects/nope/media-jobs");
    expect(missingProject.status).toBe(404);
  });

  it("fails jobs whose source is outside the job media roots and keeps the asset usable", async () => {
    const { handle } = await start(createInProcessMediaWorkerLauncher(fakeMedia()), []);
    const project = await createProjectWithVideo(handle);

    const jobs = await untilFinished(handle, project.projectId);

    expect(jobs.map((job) => [job.status, job.attempt, job.errorCode])).toEqual([
      ["failed", 1, MEDIA_PROCESS_ERROR_CODES.pathRejected],
      ["failed", 1, MEDIA_PROCESS_ERROR_CODES.pathRejected],
      ["failed", 1, MEDIA_PROCESS_ERROR_CODES.pathRejected],
    ]);
    expect(jobs[0]?.errorMessage).not.toContain(workspace);
    const asset = Object.values((await loadProject(handle, project.projectId)).assets)[0];
    expect(asset?.proxy?.status).toBe("failed");
    expect(asset?.availability).toBe("available");

    const retried = await request(
      handle,
      "POST",
      `/api/projects/${project.projectId}/media-jobs/${jobs[0]?.id ?? ""}/retry`,
      { key: "retry-proxy", body: action("retry-proxy") },
    );
    expect(retried.status).toBe(200);
    expect(MediaJobResponseV1Schema.parse(retried.json).job).toMatchObject({
      status: expect.stringMatching(/queued|running|failed/) as string,
      maxAttempts: 4,
    });
  });

  it("runs real worker processes and fails clearly with MEDIA_BINARY_MISSING without FFmpeg", async () => {
    const emptyPath = join(workspace, "empty-path");
    await mkdir(emptyPath);
    const launcher = createForkedMediaWorkerLauncher({
      environment: { PATH: emptyPath, SYSTEMROOT: process.env.SYSTEMROOT },
    });
    const { handle } = await start(launcher);
    const project = await createProjectWithVideo(handle);

    const jobs = await untilFinished(handle, project.projectId);

    expect(jobs.map((job) => [job.status, job.attempt, job.errorCode])).toEqual([
      ["failed", 1, MEDIA_PROCESS_ERROR_CODES.binaryMissing],
      ["failed", 1, MEDIA_PROCESS_ERROR_CODES.binaryMissing],
      ["failed", 1, MEDIA_PROCESS_ERROR_CODES.binaryMissing],
    ]);
    expect(jobs[0]?.errorMessage).toMatch(/ffmpeg/i);
    const asset = Object.values((await loadProject(handle, project.projectId)).assets)[0];
    expect(asset?.proxy?.status).toBe("failed");
    expect(basename(fileURLToPath(asset?.sourceUri ?? "file:///x"))).toBe("lecture.mp4");
  });
});
