/*
 * Integration tests for media ingest and derived-media processing (Requirements 1.2 to
 * 1.5 and 7.4). Each test runs the real local service through `startProjectService`
 * against a temporary data root and a real SQLite database and drives it over HTTP.
 *
 * FFmpeg is not required. FFprobe and FFmpeg are replaced by the media-process fake spawn
 * (placeholder `.exe` files satisfy the executable lookup, and the adapters still build
 * the real, shell-free argument arrays and apply the real path policy). Media jobs run
 * either in process with those fake adapters or in real forked worker processes whose
 * entry script is a small scripted worker. The last block uses the real binaries and is
 * skipped when FFmpeg is not installed.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  unlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  CONTRACT_SCHEMA_VERSION,
  ImportAssetsResponseV1Schema,
  MediaJobListResponseV1Schema,
  type ClipV1,
  type ImportAssetsResponseV1,
  type MediaJobV1,
  type ProjectSnapshotV1,
} from "@opencut/contracts";
import {
  createMediaProcessAdapters,
  MEDIA_PROCESS_ERROR_CODES,
  resolveMediaExecutable,
} from "@opencut/media-process";
import {
  createForkedMediaWorkerLauncher,
  MEDIA_WORKER_ERROR_CODES,
  type MediaWorkerLauncher,
} from "@opencut/media-worker";
import { FakeClock } from "@opencut/test-fixtures/clock";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createFakeSpawn,
  type FakeSpawnCall,
} from "../../../../packages/media-process/src/testing/fake-spawn.js";
import { createInProcessMediaWorkerLauncher } from "../../../../workers/media-worker/src/testing/in-process-launcher.js";
import { ProjectSnapshotResponseSchema } from "../../../editor-web/src/api/responses.js";
import { MEDIA_JOB_ERROR_CODES } from "../media-jobs/media-job-service.js";
import {
  startProjectService,
  type ProjectApi,
  type ProjectMediaJobOptions,
} from "../projects/project-api.js";
import type { LocalServiceHandle } from "../server.js";

/** Forked workers and polling are slower when the whole suite runs in parallel. */
const SLOW_TEST_MS = 30_000;
const FIXED_TIME = new Date("2024-01-01T00:00:00Z");
const MP4_FORMAT = "mov,mp4,m4a,3gp,3g2,mj2";

/** A file name full of characters a shell would interpret. All are legal on Windows. */
const SHELL_CHARACTER_NAME = "lesson & echo pwned; $(whoami) `id` 'q' %PATH% ^!.wav";

// ---------------------------------------------------------------------------------------
// Fake FFprobe and FFmpeg
// ---------------------------------------------------------------------------------------

function videoProbe(format: string, codec: string, width: number, height: number) {
  return {
    streams: [
      {
        index: 0,
        codec_type: "video",
        codec_name: codec,
        width,
        height,
        avg_frame_rate: "30/1",
        duration: "2.000000",
      },
      {
        index: 1,
        codec_type: "audio",
        codec_name: "aac",
        sample_rate: "48000",
        channels: 2,
        duration: "2.000000",
      },
    ],
    format: { format_name: format, duration: "2.000000" },
  };
}

const WAV_PROBE = {
  streams: [
    {
      index: 0,
      codec_type: "audio",
      codec_name: "pcm_s16le",
      sample_rate: "8000",
      channels: 1,
      duration: "0.250000",
    },
  ],
  format: { format_name: "wav", duration: "0.250000" },
};

/** FFprobe output by file name. Any other file fails the way FFprobe fails on corrupt input. */
const PROBES: Readonly<Record<string, unknown>> = {
  [MEDIA_FIXTURES.spokenAudio.name]: WAV_PROBE,
  [MEDIA_FIXTURES.youtubeImage.name]: {
    streams: [{ index: 0, codec_type: "video", codec_name: "ppm", width: 160, height: 90 }],
    format: { format_name: "ppm_pipe" },
  },
  [SHELL_CHARACTER_NAME]: WAV_PROBE,
  "private.wav": WAV_PROBE,
  "lesson.mp4": videoProbe(MP4_FORMAT, "h264", 1920, 1080),
  "small.mp4": videoProbe(MP4_FORMAT, "h264", 1280, 720),
  "lecture.avi": videoProbe("avi", "h264", 1920, 1080),
  "old-tape.mp4": videoProbe(MP4_FORMAT, "mpeg2video", 720, 576),
  "notes.txt": {
    streams: [{ index: 0, codec_type: "video", codec_name: "ansi", width: 640, height: 400 }],
    format: { format_name: "tty", duration: "1.000000" },
  },
};

type DerivedOperation = "proxy" | "thumbnail" | "waveform" | "audio_extraction";

function operationOf(args: readonly string[]): DerivedOperation {
  if (args.includes("libx264")) return "proxy";
  if (args.includes("-frames:v")) return "thumbnail";
  if (args.includes("s16le")) return "waveform";
  return "audio_extraction";
}

interface FakeMedia {
  readonly adapters: ReturnType<typeof createMediaProcessAdapters>;
  readonly calls: FakeSpawnCall[];
  /** FFmpeg runs for these operations exit with an unclassified error. */
  readonly failing: Set<DerivedOperation>;
}

let workspace: string;
let dataRoot: string;
let mediaRoot: string;
let outsideRoot: string;
let binRoot: string;
let ffmpegPath: string;
let ffprobePath: string;
let keyCounter = 0;

function createFakeMedia(): FakeMedia {
  const failing = new Set<DerivedOperation>();
  const fake = createFakeSpawn((child, call) => {
    const lastArg = (call.args.at(-1) ?? "").replace(/^file:/, "");
    if (call.command === ffprobePath) {
      const probe = PROBES[basename(lastArg)];
      if (probe === undefined) {
        child.stderr.write(`${lastArg}: Invalid data found when processing input\n`);
        void child.exit(1);
        return;
      }
      child.stdout.write(JSON.stringify(probe));
      void child.exit(0);
      return;
    }
    const operation = operationOf(call.args);
    if (failing.has(operation)) {
      child.stderr.write("Conversion failed!\n");
      void child.exit(1);
      return;
    }
    void (async () => {
      if (call.args.includes("-progress")) {
        child.stdout.write("out_time_us=1000000\nprogress=continue\n");
      }
      await writeFile(lastArg, "encoded output");
      await child.exit(0);
    })();
  });
  return {
    adapters: createMediaProcessAdapters({
      ffmpegPath,
      ffprobePath,
      environment: { PATH: binRoot },
      spawn: fake.spawn,
    }),
    calls: fake.calls,
    failing,
  };
}

// ---------------------------------------------------------------------------------------
// Service harness
// ---------------------------------------------------------------------------------------

interface Instance {
  readonly handle: LocalServiceHandle;
  readonly api: ProjectApi;
}

const running: Instance[] = [];

async function launch(
  media: FakeMedia,
  mediaJobs: Partial<ProjectMediaJobOptions> = {},
): Promise<Instance> {
  const { handle, api } = await startProjectService(
    { dataRoot },
    {
      assetImport: { media: media.adapters, mediaRoots: [mediaRoot] },
      // Autosave timers never fire, so a crashed instance never writes again.
      autosave: { timers: new FakeClock(Date.now()) },
      mediaJobs: {
        launcher: createInProcessMediaWorkerLauncher(media.adapters),
        retryBaseDelayMs: 10,
        ...mediaJobs,
      },
    },
  );
  const instance = { handle, api };
  running.push(instance);
  return instance;
}

async function shutDown(instance: Instance): Promise<void> {
  running.splice(running.indexOf(instance), 1);
  await instance.handle.close();
}

/** Abandons the service as a crash would: no shutdown hooks run, so jobs stay `running`. */
async function crash(instance: Instance): Promise<void> {
  running.splice(running.indexOf(instance), 1);
  instance.handle.httpServer.closeAllConnections();
  await new Promise<void>((resolve) => instance.handle.httpServer.close(() => resolve()));
  instance.handle.storage.database.close();
}

interface JsonResponse {
  readonly status: number;
  readonly json: unknown;
}

async function request(
  instance: Instance,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  key?: string,
): Promise<JsonResponse> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${instance.handle.sessionToken}`,
    "Content-Type": "application/json",
  };
  if (key !== undefined) headers["Idempotency-Key"] = key;
  const response = await fetch(`${instance.handle.origin}${path}`, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, json: await response.json() };
}

function nextKey(prefix: string): string {
  keyCounter += 1;
  return `${prefix}-${String(keyCounter)}`;
}

async function createProject(instance: Instance): Promise<ProjectSnapshotV1> {
  const response = await request(
    instance,
    "POST",
    "/api/projects",
    { schemaVersion: CONTRACT_SCHEMA_VERSION, name: "Fractions", autosaveInactivityMs: 60_000 },
    nextKey("create"),
  );
  expect(response.status).toBe(201);
  return ProjectSnapshotResponseSchema.parse(response.json).snapshot;
}

async function importAssets(
  instance: Instance,
  projectId: string,
  sourceUris: readonly string[],
): Promise<{ status: number; result: ImportAssetsResponseV1 }> {
  const key = nextKey("import");
  const response = await request(
    instance,
    "POST",
    `/api/projects/${projectId}/assets`,
    { schemaVersion: CONTRACT_SCHEMA_VERSION, sourceUris, idempotencyKey: key },
    key,
  );
  return { status: response.status, result: ImportAssetsResponseV1Schema.parse(response.json) };
}

async function loadProject(instance: Instance, projectId: string): Promise<ProjectSnapshotV1> {
  const response = await request(instance, "GET", `/api/projects/${projectId}`);
  expect(response.status).toBe(200);
  return ProjectSnapshotResponseSchema.parse(response.json).snapshot;
}

async function listJobs(instance: Instance, projectId: string): Promise<MediaJobV1[]> {
  const response = await request(instance, "GET", `/api/projects/${projectId}/media-jobs`);
  expect(response.status).toBe(200);
  return MediaJobListResponseV1Schema.parse(response.json).jobs;
}

async function until<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  description: string,
): Promise<T> {
  const deadline = Date.now() + SLOW_TEST_MS - 5_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}.`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const FINISHED: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

/** Waits until `count` jobs exist and all have finished, and their results are recorded. */
async function untilJobsFinished(
  instance: Instance,
  projectId: string,
  count: number,
): Promise<MediaJobV1[]> {
  const jobs = await until(
    () => listJobs(instance, projectId),
    (current) => current.length === count && current.every((job) => FINISHED.has(job.status)),
    `${String(count)} finished media jobs`,
  );
  await instance.api.mediaJobs?.whenSettled();
  return jobs;
}

function jobFor(jobs: readonly MediaJobV1[], assetId: string, operation: string): MediaJobV1 {
  const job = jobs.find((item) => item.assetId === assetId && item.operation === operation);
  if (job === undefined) throw new Error(`No ${operation} job for ${assetId}.`);
  return job;
}

function operationsByAsset(jobs: readonly MediaJobV1[]): Record<string, string[]> {
  const grouped: Record<string, string[]> = {};
  for (const job of jobs) (grouped[job.assetId] ??= []).push(job.operation);
  for (const operations of Object.values(grouped)) operations.sort();
  return grouped;
}

// ---------------------------------------------------------------------------------------
// Source files
// ---------------------------------------------------------------------------------------

async function writeMedia(
  name: string,
  bytes: Uint8Array | string,
  root = mediaRoot,
): Promise<string> {
  const path = join(root, name);
  await writeFile(path, bytes);
  await utimes(path, FIXED_TIME, FIXED_TIME);
  return path;
}

interface SourceState {
  readonly sha256: string;
  readonly size: number;
  readonly mtimeMs: number;
}

async function sourceState(path: string): Promise<SourceState> {
  const [bytes, info] = await Promise.all([readFile(path), stat(path)]);
  return {
    sha256: createHash("sha256").update(bytes).digest("hex"),
    size: info.size,
    mtimeMs: info.mtimeMs,
  };
}

async function sourceStates(paths: readonly string[]): Promise<SourceState[]> {
  return Promise.all(paths.map((path) => sourceState(path)));
}

function sha256Fingerprint(bytes: Uint8Array | string): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function ffmpegCalls(media: FakeMedia): FakeSpawnCall[] {
  return media.calls.filter((call) => call.command === ffmpegPath);
}

/** No absolute directory of the test layout appears in `value`'s JSON. */
function expectNoRoots(value: unknown): void {
  const json = JSON.stringify(value);
  for (const root of [workspace, mediaRoot, outsideRoot, dataRoot]) {
    expect(json).not.toContain(root);
    expect(json).not.toContain(root.replaceAll("\\", "\\\\"));
    expect(json).not.toContain(pathToFileURL(root).href);
  }
}

/** Entries left in a Project's media job work area. A missing work area counts as empty. */
async function leftoverWorkDirectories(projectId: string): Promise<string[]> {
  const workArea = join(dataRoot, "projects", projectId, "temporary", "media-jobs");
  try {
    return await readdir(workArea);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

function clip(id: string, assetId: string, durationUs: number): ClipV1 {
  return {
    id,
    assetId,
    timelineStartUs: 0,
    timelineDurationUs: durationUs,
    sourceStartUs: 0,
    sourceDurationUs: durationUs,
    transform: null,
    gain: 1,
    generatedContent: null,
  };
}

async function addClip(
  instance: Instance,
  project: ProjectSnapshotV1,
  expectedRevision: number,
  trackId: string,
  added: ClipV1,
): Promise<ProjectSnapshotV1> {
  const key = nextKey("add-clip");
  const response = await request(
    instance,
    "POST",
    `/api/projects/${project.projectId}/commands`,
    {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      envelope: {
        id: `command-${key}`,
        idempotencyKey: key,
        expectedRevision,
        actor: "creator",
        command: { type: "add_clip", variantId: project.activeVariantId, trackId, clip: added },
      },
    },
    key,
  );
  expect(response.status).toBe(200);
  return ProjectSnapshotResponseSchema.parse(response.json).snapshot;
}

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-media-ingest-")));
  dataRoot = join(workspace, "data");
  mediaRoot = join(workspace, "creator media");
  outsideRoot = join(workspace, "outside");
  binRoot = join(workspace, "bin");
  await Promise.all(
    [dataRoot, mediaRoot, outsideRoot, binRoot].map((dir) => mkdir(dir, { recursive: true })),
  );
  const executable = async (tool: string): Promise<string> => {
    const path = join(binRoot, process.platform === "win32" ? `${tool}.exe` : tool);
    await writeFile(path, "not a real executable");
    await chmod(path, 0o755);
    return path;
  };
  ffmpegPath = await executable("ffmpeg");
  ffprobePath = await executable("ffprobe");
});

afterEach(async () => {
  await Promise.all(running.splice(0).map(({ handle }) => handle.close()));
  await rm(workspace, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------------------
// 1. Supported media (Requirements 1.2, 1.3, 1.5)
// ---------------------------------------------------------------------------------------

describe("supported media", () => {
  it(
    "registers video, audio, and image assets and queues derived media per asset",
    async () => {
      const media = createFakeMedia();
      const service = await launch(media);
      const project = await createProject(service);
      const sources = {
        lesson: await writeMedia("lesson.mp4", "1080p h264 lecture bytes"),
        small: await writeMedia("small.mp4", "720p h264 lecture bytes"),
        audio: await writeMedia(MEDIA_FIXTURES.spokenAudio.name, MEDIA_FIXTURES.spokenAudio.bytes),
        image: await writeMedia(
          MEDIA_FIXTURES.youtubeImage.name,
          MEDIA_FIXTURES.youtubeImage.bytes,
        ),
      };
      const paths = Object.values(sources);
      const before = await sourceStates(paths);

      const { status, result } = await importAssets(service, project.projectId, paths);

      expect(status).toBe(201);
      expect(result.rejected).toEqual([]);
      expect(result.accepted.map(({ displayName, asset }) => [displayName, asset.kind])).toEqual([
        ["lesson.mp4", "video"],
        ["small.mp4", "video"],
        ["spoken-audio.wav", "audio"],
        ["youtube-16x9.ppm", "image"],
      ]);
      const [lesson, small, audio, image] = result.accepted.map(({ asset }) => asset);
      if (lesson === undefined || small === undefined || audio === undefined) {
        throw new Error("Expected four accepted assets.");
      }
      expect(lesson).toMatchObject({
        sourceUri: pathToFileURL(sources.lesson).href,
        fingerprint: sha256Fingerprint("1080p h264 lecture bytes"),
        availability: "available",
        proxy: null,
        probe: { format: MP4_FORMAT, durationUs: 2_000_000 },
      });
      expect(lesson.probe.streams[0]).toMatchObject({
        kind: "video",
        codec: "h264",
        width: 1920,
        height: 1080,
      });
      expect(audio).toMatchObject({
        fingerprint: sha256Fingerprint(MEDIA_FIXTURES.spokenAudio.bytes),
        probe: { format: "wav", durationUs: 250_000 },
      });
      expect(image?.fingerprint).toBe(sha256Fingerprint(MEDIA_FIXTURES.youtubeImage.bytes));

      // The derived-media rule: only the 1080p video needs a proxy; images get nothing.
      const jobs = await untilJobsFinished(service, project.projectId, 6);
      expect(operationsByAsset(jobs)).toEqual({
        [lesson.id]: ["proxy", "thumbnail", "waveform"],
        [small.id]: ["thumbnail", "waveform"],
        [audio.id]: ["waveform"],
      });
      expect(jobs.every((job) => job.status === "completed")).toBe(true);

      const snapshot = await loadProject(service, project.projectId);
      expect(snapshot.assets[lesson.id]?.proxy).toMatchObject({
        status: "ready",
        width: 1280,
        height: 720,
        uri: jobFor(jobs, lesson.id, "proxy").output?.uri,
      });
      expect(snapshot.assets[small.id]?.proxy).toBeNull();
      // Final rendering keeps reading the Source Asset.
      expect(snapshot.assets[lesson.id]?.sourceUri).toBe(lesson.sourceUri);
      expect(await sourceStates(paths)).toEqual(before);
    },
    SLOW_TEST_MS,
  );
});

// ---------------------------------------------------------------------------------------
// 2. Unsupported and corrupt media (Requirement 1.4)
// ---------------------------------------------------------------------------------------

describe("unsupported and corrupt media", () => {
  it("rejects each bad file with a stable code and a plain reason and accepts the good ones", async () => {
    const media = createFakeMedia();
    const service = await launch(media);
    const project = await createProject(service);
    const paths = [
      await writeMedia(MEDIA_FIXTURES.corruptVideo.name, MEDIA_FIXTURES.corruptVideo.bytes),
      await writeMedia(MEDIA_FIXTURES.spokenAudio.name, MEDIA_FIXTURES.spokenAudio.bytes),
      await writeMedia(
        MEDIA_FIXTURES.unsupportedDocument.name,
        MEDIA_FIXTURES.unsupportedDocument.bytes,
      ),
      await writeMedia("lecture.avi", "avi bytes"),
      await writeMedia("old-tape.mp4", "mpeg-2 bytes"),
      await writeMedia("notes.txt", "lesson notes"),
      await writeMedia("lesson.mp4", "h264 bytes"),
    ];
    const before = await sourceStates(paths);

    const { status, result } = await importAssets(service, project.projectId, paths);

    expect(status).toBe(201);
    expect(result.accepted.map(({ index, displayName }) => [index, displayName])).toEqual([
      [1, "spoken-audio.wav"],
      [6, "lesson.mp4"],
    ]);
    expect(
      result.rejected.map(({ index, displayName, code }) => [index, displayName, code]),
    ).toEqual([
      [0, "corrupt-video.mp4", MEDIA_PROCESS_ERROR_CODES.unsupportedInput],
      [2, "unsupported.xyz", MEDIA_PROCESS_ERROR_CODES.unsupportedInput],
      [3, "lecture.avi", MEDIA_PROCESS_ERROR_CODES.unsupportedFormat],
      [4, "old-tape.mp4", MEDIA_PROCESS_ERROR_CODES.unsupportedCodec],
      [5, "notes.txt", MEDIA_PROCESS_ERROR_CODES.unsupportedFormat],
    ]);
    const messages = result.rejected.map(({ message }) => message);
    expect(messages[0]).toMatch(/corrupt or uses a format OpenCut cannot decode/);
    expect(messages[2]).toMatch(/file format "avi" is not supported\. Supported formats: /);
    expect(messages[3]).toMatch(/video codec "mpeg2video" is not supported/);
    expect(messages[4]).toMatch(/file format "tty" is not supported/);
    // Neither the reasons nor FFprobe's redacted stderr reveal where the files live.
    expectNoRoots(result.rejected);

    const snapshot = await loadProject(service, project.projectId);
    expect(
      Object.values(snapshot.assets).map((asset) => basename(fileURLToPath(asset.sourceUri))),
    ).toEqual(["spoken-audio.wav", "lesson.mp4"]);
    // Rejected files are only read.
    expect(await sourceStates(paths)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------------------
// 3. Missing media (Requirements 1.4, 7.4)
// ---------------------------------------------------------------------------------------

describe("missing media", () => {
  it("rejects a file that does not exist at import", async () => {
    const media = createFakeMedia();
    const service = await launch(media);
    const project = await createProject(service);

    const { status, result } = await importAssets(service, project.projectId, [
      join(mediaRoot, "never-recorded.mp4"),
    ]);

    expect(status).toBe(200);
    expect(result.accepted).toEqual([]);
    expect(result.rejected).toEqual([
      expect.objectContaining({
        displayName: "never-recorded.mp4",
        code: MEDIA_PROCESS_ERROR_CODES.inputMissing,
        message: expect.stringMatching(/does not exist/) as string,
      }),
    ]);
    expect(media.calls).toEqual([]);
    expect((await loadProject(service, project.projectId)).revision).toBe(0);
  });

  it(
    "reports a source deleted after import as missing and still loads the rest of the Project",
    async () => {
      const media = createFakeMedia();
      let service = await launch(media, { automaticJobs: false });
      const project = await createProject(service);
      const videoPath = await writeMedia("small.mp4", "720p bytes");
      const audioPath = await writeMedia(
        MEDIA_FIXTURES.spokenAudio.name,
        MEDIA_FIXTURES.spokenAudio.bytes,
      );
      const { result } = await importAssets(service, project.projectId, [videoPath, audioPath]);
      const [video, audio] = result.accepted.map(({ asset }) => asset);
      if (video === undefined || audio === undefined) throw new Error("Expected two assets.");
      await addClip(service, project, 1, "track-video-1", clip("clip-video", video.id, 2_000_000));
      const edited = await addClip(
        service,
        project,
        2,
        "track-audio-1",
        clip("clip-audio", audio.id, 250_000),
      );

      await unlink(audioPath);
      const loaded = await loadProject(service, project.projectId);

      expect(loaded.assets[audio.id]?.availability).toBe("missing");
      expect(loaded.assets[video.id]?.availability).toBe("available");
      // Everything else loads unchanged, and the affected Clip is identifiable by its asset.
      expect(loaded.revision).toBe(edited.revision);
      expect(loaded.variants).toEqual(edited.variants);
      expect({ ...loaded.assets[audio.id], availability: "available" }).toEqual(
        edited.assets[audio.id],
      );
      const affected = Object.values(loaded.variants).flatMap((variant) =>
        variant.tracks.flatMap((track) =>
          track.clips
            .filter((item) => loaded.assets[item.assetId ?? ""]?.availability === "missing")
            .map((item) => [track.id, item.id]),
        ),
      );
      expect(affected).toEqual([["track-audio-1", "clip-audio"]]);

      // The same after a restart; the check is never persisted as a revision.
      await shutDown(service);
      service = await launch(media, { automaticJobs: false });
      const reopened = await loadProject(service, project.projectId);
      expect(reopened.assets[audio.id]?.availability).toBe("missing");
      expect(reopened.revision).toBe(edited.revision);

      // The project stays editable while the source is missing.
      const moved = await request(
        service,
        "POST",
        `/api/projects/${project.projectId}/history/undo`,
        {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          expectedRevision: edited.revision,
          idempotencyKey: "undo-1",
        },
        "undo-1",
      );
      expect(moved.status).toBe(200);

      // When the file comes back, the asset is available again.
      await writeMedia(MEDIA_FIXTURES.spokenAudio.name, MEDIA_FIXTURES.spokenAudio.bytes);
      expect((await loadProject(service, project.projectId)).assets[audio.id]?.availability).toBe(
        "available",
      );
    },
    SLOW_TEST_MS,
  );
});

// ---------------------------------------------------------------------------------------
// 4 and 5. Source-byte preservation and proxy fallback (Requirements 1.3, 1.5)
// ---------------------------------------------------------------------------------------

describe("proxy fallback", () => {
  it(
    "records a failed proxy after every attempt fails and keeps the asset and Project usable",
    async () => {
      const media = createFakeMedia();
      media.failing.add("proxy");
      const service = await launch(media, { maxAttempts: 2 });
      const project = await createProject(service);
      const source = await writeMedia("lesson.mp4", "1080p h264 lecture bytes");
      const before = await sourceState(source);

      const { result } = await importAssets(service, project.projectId, [source]);
      const asset = result.accepted[0]?.asset;
      if (asset === undefined) throw new Error("Expected the video to be accepted.");
      const jobs = await untilJobsFinished(service, project.projectId, 3);

      expect(jobFor(jobs, asset.id, "proxy")).toMatchObject({
        status: "failed",
        attempt: 2,
        maxAttempts: 2,
        errorCode: MEDIA_PROCESS_ERROR_CODES.nonZeroExit,
        output: null,
      });
      expect(jobFor(jobs, asset.id, "thumbnail").status).toBe("completed");
      expect(jobFor(jobs, asset.id, "waveform").status).toBe("completed");
      expect(ffmpegCalls(media).filter((call) => operationOf(call.args) === "proxy")).toHaveLength(
        2,
      );
      expectNoRoots(jobs.map(({ errorMessage }) => errorMessage));

      const snapshot = await loadProject(service, project.projectId);
      const stored = snapshot.assets[asset.id];
      expect(stored?.proxy?.status).toBe("failed");
      expect(existsSync(fileURLToPath(stored?.proxy?.uri ?? "file:///missing"))).toBe(false);
      expect(stored).toMatchObject({
        sourceUri: asset.sourceUri,
        fingerprint: asset.fingerprint,
        probe: asset.probe,
        availability: "available",
      });
      expect(await leftoverWorkDirectories(project.projectId)).toEqual([]);

      // The Source Asset can still be edited onto the Timeline.
      const edited = await addClip(
        service,
        project,
        snapshot.revision,
        "track-video-1",
        clip("clip-lesson", asset.id, 2_000_000),
      );
      expect(edited.variants[project.activeVariantId]?.tracks[0]?.clips[0]?.assetId).toBe(asset.id);
      expect(await sourceState(source)).toEqual(before);
    },
    SLOW_TEST_MS,
  );
});

// ---------------------------------------------------------------------------------------
// 6. Worker failure (Requirements 1.5, 7.3)
// ---------------------------------------------------------------------------------------

/**
 * A real worker process for the forked launcher. Proxy jobs report progress and then
 * exit without a result, as a crashing worker would; other jobs write a small output and
 * complete.
 */
const CRASHING_WORKER = `
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";

process.on("message", (message) => {
  if (message.type !== "run") return;
  const job = message.job;
  if (job.settings.operation === "proxy") {
    process.send(
      { type: "progress", jobId: job.jobId,
        progress: { percent: 25, processedDurationUs: 500000, phase: "transcoding" } },
      () => process.exit(3),
    );
    return;
  }
  mkdirSync(dirname(job.outputPath), { recursive: true });
  writeFileSync(job.outputPath, "derived");
  process.send(
    { type: "completed", jobId: job.jobId, output: {
      uri: pathToFileURL(job.outputPath).href, mimeType: "application/octet-stream",
      sizeBytes: 7, width: null, height: null, durationUs: null } },
    () => process.disconnect(),
  );
});
`;

/**
 * Starts proxy jobs and never finishes them, so the proxy stays `running` until the
 * "crash". Other jobs run normally, so the proxy starts whatever order the queue picks.
 */
function hangingProxyLauncher(
  media: FakeMedia,
): MediaWorkerLauncher & { readonly launchedProxies: string[] } {
  const launchedProxies: string[] = [];
  const normal = createInProcessMediaWorkerLauncher(media.adapters);
  return {
    launchedProxies,
    launch(job, onProgress) {
      if (job.settings.operation !== "proxy") return normal.launch(job, onProgress);
      launchedProxies.push(job.jobId);
      return { outcome: new Promise(() => undefined), cancel: () => undefined };
    },
  };
}

describe("worker failure", () => {
  it(
    "retries a crashed worker, fails it after the last attempt, and keeps the queue moving",
    async () => {
      const entryPath = join(workspace, "crashing-worker.mjs");
      await writeFile(entryPath, CRASHING_WORKER);
      const media = createFakeMedia();
      const service = await launch(media, {
        maxAttempts: 2,
        launcher: createForkedMediaWorkerLauncher({
          entryPath,
          environment: { PATH: binRoot, SYSTEMROOT: process.env.SYSTEMROOT },
        }),
      });
      const project = await createProject(service);
      const source = await writeMedia("lesson.mp4", "1080p h264 lecture bytes");
      const before = await sourceState(source);

      const { result } = await importAssets(service, project.projectId, [source]);
      const asset = result.accepted[0]?.asset;
      if (asset === undefined) throw new Error("Expected the video to be accepted.");
      const jobs = await untilJobsFinished(service, project.projectId, 3);

      expect(jobFor(jobs, asset.id, "proxy")).toMatchObject({
        status: "failed",
        attempt: 2,
        errorCode: MEDIA_WORKER_ERROR_CODES.crashed,
      });
      // The crashed proxy did not block the jobs queued behind it.
      expect(
        [jobFor(jobs, asset.id, "thumbnail"), jobFor(jobs, asset.id, "waveform")].map((job) => [
          job.status,
          job.attempt,
        ]),
      ).toEqual([
        ["completed", 1],
        ["completed", 1],
      ]);
      const snapshot = await loadProject(service, project.projectId);
      expect(snapshot.assets[asset.id]?.proxy?.status).toBe("failed");
      expect(snapshot.assets[asset.id]?.availability).toBe("available");
      expect(await leftoverWorkDirectories(project.projectId)).toEqual([]);
      // Workers ran in their own processes, so no FFmpeg ran in the service.
      expect(ffmpegCalls(media)).toEqual([]);
      expect(await sourceState(source)).toEqual(before);
    },
    SLOW_TEST_MS,
  );

  it.each([
    { maxAttempts: 3, proxy: ["completed", 2, null, "ready"] },
    { maxAttempts: 1, proxy: ["failed", 1, MEDIA_JOB_ERROR_CODES.interrupted, "failed"] },
  ])(
    "recovers a job left running by a crash (maxAttempts $maxAttempts)",
    async ({ maxAttempts, proxy }) => {
      const media = createFakeMedia();
      const launcher = hangingProxyLauncher(media);
      const first = await launch(media, { maxAttempts, launcher });
      const project = await createProject(first);
      const source = await writeMedia("lesson.mp4", "1080p h264 lecture bytes");
      const before = await sourceState(source);
      const { result } = await importAssets(first, project.projectId, [source]);
      const asset = result.accepted[0]?.asset;
      if (asset === undefined) throw new Error("Expected the video to be accepted.");
      await until(
        () => listJobs(first, project.projectId),
        (jobs) => jobs.some((job) => job.operation === "proxy" && job.status === "running"),
        "the proxy job to start",
      );
      expect(launcher.launchedProxies).toHaveLength(1);

      await crash(first);
      const second = await launch(media, { maxAttempts });
      const jobs = await untilJobsFinished(second, project.projectId, 3);

      const proxyJob = jobFor(jobs, asset.id, "proxy");
      expect([proxyJob.status, proxyJob.attempt, proxyJob.errorCode]).toEqual(proxy.slice(0, 3));
      // Jobs that finished before the crash or were still queued complete exactly once.
      expect(jobFor(jobs, asset.id, "thumbnail")).toMatchObject({
        status: "completed",
        attempt: 1,
      });
      expect(jobFor(jobs, asset.id, "waveform")).toMatchObject({ status: "completed", attempt: 1 });
      const snapshot = await loadProject(second, project.projectId);
      expect(snapshot.assets[asset.id]?.proxy?.status).toBe(proxy[3]);
      expect(snapshot.assets[asset.id]?.sourceUri).toBe(asset.sourceUri);
      expect(await sourceState(source)).toEqual(before);
    },
    SLOW_TEST_MS,
  );
});

// ---------------------------------------------------------------------------------------
// 7. Path-boundary rejection (Requirements 1.3, 1.4)
// ---------------------------------------------------------------------------------------

describe("path boundaries", () => {
  it("rejects paths outside the media roots, traversal, and junction escapes without spawning", async () => {
    const media = createFakeMedia();
    const service = await launch(media);
    const project = await createProject(service);
    const outside = await writeMedia("private.wav", MEDIA_FIXTURES.spokenAudio.bytes, outsideRoot);
    // A directory junction (Windows) or directory symlink inside the media root that
    // points outside it. Junctions need no special privileges.
    await symlink(
      outsideRoot,
      join(mediaRoot, "escape"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const before = await sourceState(outside);

    const { status, result } = await importAssets(service, project.projectId, [
      outside,
      `${mediaRoot}${sep}..${sep}outside${sep}private.wav`,
      `${pathToFileURL(mediaRoot).href}/../outside/private.wav`,
      join(mediaRoot, "escape", "private.wav"),
      `..${sep}outside${sep}private.wav`,
      "https://example.com/private.wav",
    ]);

    expect(status).toBe(200);
    expect(result.accepted).toEqual([]);
    expect(result.rejected.map(({ displayName, code }) => [displayName, code])).toEqual(
      Array.from({ length: 6 }, () => ["private.wav", MEDIA_PROCESS_ERROR_CODES.pathRejected]),
    );
    expectNoRoots(result.rejected);
    // Rejected before any process started.
    expect(media.calls).toEqual([]);
    expect((await loadProject(service, project.projectId)).assets).toEqual({});
    expect(await sourceState(outside)).toEqual(before);
  });

  it("rejects a file symlink that escapes the media root", async (context) => {
    const media = createFakeMedia();
    const service = await launch(media);
    const project = await createProject(service);
    const outside = await writeMedia("private.wav", MEDIA_FIXTURES.spokenAudio.bytes, outsideRoot);
    try {
      await symlink(outside, join(mediaRoot, "linked.wav"), "file");
    } catch (error) {
      // File symlinks need Developer Mode or elevation on Windows.
      if (error instanceof Error && "code" in error && error.code === "EPERM") {
        context.skip();
      }
      throw error;
    }

    const { result } = await importAssets(service, project.projectId, [
      join(mediaRoot, "linked.wav"),
    ]);

    expect(result.rejected.map(({ displayName, code }) => [displayName, code])).toEqual([
      ["linked.wav", MEDIA_PROCESS_ERROR_CODES.pathRejected],
    ]);
    expect(media.calls).toEqual([]);
  });

  it(
    "passes a file name with shell characters as one argument and never through a shell",
    async () => {
      const media = createFakeMedia();
      const service = await launch(media);
      const project = await createProject(service);
      const source = await writeMedia(SHELL_CHARACTER_NAME, MEDIA_FIXTURES.spokenAudio.bytes);
      const before = await sourceState(source);

      const { status, result } = await importAssets(service, project.projectId, [source]);

      expect(status).toBe(201);
      expect(result.accepted[0]?.displayName).toBe(SHELL_CHARACTER_NAME);
      const assetId = result.accepted[0]?.asset.id ?? "";
      const [waveform] = await untilJobsFinished(service, project.projectId, 1);
      expect(waveform).toMatchObject({ assetId, operation: "waveform", status: "completed" });

      expect(media.calls.map((call) => call.command)).toEqual([ffprobePath, ffmpegPath]);
      for (const call of media.calls) {
        expect(call.options.shell).toBe(false);
        expect(call.args).toContain(`file:${source}`);
        expect(call.args.filter((arg) => arg.includes(SHELL_CHARACTER_NAME))).toEqual([
          `file:${source}`,
        ]);
      }
      expect(await sourceState(source)).toEqual(before);
    },
    SLOW_TEST_MS,
  );

  it(
    "fails derived-media jobs whose source is outside the job media roots without spawning",
    async () => {
      const media = createFakeMedia();
      const service = await launch(media, { mediaRoots: [] });
      const project = await createProject(service);
      const source = await writeMedia("lesson.mp4", "1080p h264 lecture bytes");

      await importAssets(service, project.projectId, [source]);
      const jobs = await untilJobsFinished(service, project.projectId, 3);

      expect(jobs.map((job) => [job.operation, job.status, job.errorCode])).toEqual([
        ["proxy", "failed", MEDIA_PROCESS_ERROR_CODES.pathRejected],
        ["thumbnail", "failed", MEDIA_PROCESS_ERROR_CODES.pathRejected],
        ["waveform", "failed", MEDIA_PROCESS_ERROR_CODES.pathRejected],
      ]);
      expect(ffmpegCalls(media)).toEqual([]);
      expectNoRoots(jobs.map(({ errorMessage, errorCode }) => [errorCode, errorMessage]));
    },
    SLOW_TEST_MS,
  );
});

// ---------------------------------------------------------------------------------------
// Real FFmpeg and FFprobe (skipped when they are not installed)
// ---------------------------------------------------------------------------------------

const binariesAvailable = await Promise.all([
  resolveMediaExecutable("ffmpeg"),
  resolveMediaExecutable("ffprobe"),
]).then(
  () => true,
  () => false,
);

describe.skipIf(!binariesAvailable)("with real FFmpeg binaries", () => {
  it(
    "imports fixtures, rejects the corrupt one, and builds a waveform in a forked worker",
    async () => {
      const { handle, api } = await startProjectService(
        { dataRoot },
        {
          assetImport: { mediaRoots: [mediaRoot] },
          autosave: { timers: new FakeClock(Date.now()) },
          mediaJobs: { launcher: createForkedMediaWorkerLauncher(), retryBaseDelayMs: 10 },
        },
      );
      const service = { handle, api };
      running.push(service);
      const project = await createProject(service);
      const paths = [
        await writeMedia(MEDIA_FIXTURES.spokenAudio.name, MEDIA_FIXTURES.spokenAudio.bytes),
        await writeMedia(MEDIA_FIXTURES.youtubeImage.name, MEDIA_FIXTURES.youtubeImage.bytes),
        await writeMedia(MEDIA_FIXTURES.corruptVideo.name, MEDIA_FIXTURES.corruptVideo.bytes),
      ];
      const before = await sourceStates(paths);

      const { result } = await importAssets(service, project.projectId, paths);

      expect(result.accepted.map(({ asset }) => asset.kind)).toEqual(["audio", "image"]);
      expect(result.rejected.map(({ code }) => code)).toEqual([
        MEDIA_PROCESS_ERROR_CODES.unsupportedInput,
      ]);
      const [waveform] = await untilJobsFinished(service, project.projectId, 1);
      expect(waveform).toMatchObject({ operation: "waveform", status: "completed" });
      expect(await sourceStates(paths)).toEqual(before);
    },
    SLOW_TEST_MS,
  );
});
