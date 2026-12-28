/*
 * End-to-end export tests for both platform presets (Requirements 7.2, 8.4–8.8), through
 * the local service, the forked Render Worker, and real FFmpeg:
 *
 * - golden frames: layout regions are checked against expected colours, and a small
 *   thumbnail is compared with a checked-in golden (UPDATE_GOLDENS=1 rewrites them);
 * - audio/video synchronization: a flash frame and a beep recorded together stay
 *   together after trimming and moving the clip;
 * - output probe: codecs, profile, pixel format, frame rate, audio format, duration,
 *   and "faststart" (index before media) match platform upload requirements;
 * - cancellation races, a worker crash (no FFmpeg left running), a full disk, and a
 *   source file that disappears after the export was queued.
 */
import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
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
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  CONTRACT_SCHEMA_VERSION,
  type ProjectSnapshotV1,
  type RenderJobV1,
} from "@opencut/contracts";
import { resolveMediaExecutable } from "@opencut/media-process";
import { buildLayoutCommand } from "@opencut/timeline-core";
import {
  createForkedRenderWorkerLauncher,
  RENDER_ERROR_CODES,
  type RenderWorkerLauncher,
} from "@opencut/render-worker";
import { FakeClock } from "@opencut/test-fixtures/clock";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { startProjectService, type ProjectApi } from "../projects/project-api.js";
import type { LocalServiceHandle } from "../server.js";

const S = 1_000_000;
const run = promisify(execFile);
const tools = await Promise.all([
  resolveMediaExecutable("ffmpeg"),
  resolveMediaExecutable("ffprobe"),
]).then(
  ([ffmpeg, ffprobe]) => ({ ffmpeg, ffprobe }),
  () => null,
);
const WORKER_ENTRY = fileURLToPath(
  new URL("../../../../workers/render-worker/dist/worker-main.js", import.meta.url),
);
const GOLDEN_DIR = fileURLToPath(new URL("./goldens/", import.meta.url));
const enabled = tools !== null && existsSync(WORKER_ENTRY);

let media: string;
let workspace: string;
let service: { handle: LocalServiceHandle; api: ProjectApi } | undefined;
let keys = 0;
const key = (prefix: string) => `${prefix}-${String(++keys)}`;

beforeAll(async () => {
  if (!enabled || tools === null) return;
  media = await realpath(await mkdtemp(join(tmpdir(), "opencut-export-media-")));
  const ff = (args: string[]) =>
    run(tools.ffmpeg, ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", ...args]);
  await ff([
    "-f",
    "lavfi",
    "-i",
    "color=c=0xff0000:s=640x360:d=1",
    "-frames:v",
    "1",
    join(media, "red.png"),
  ]);
  await ff([
    "-f",
    "lavfi",
    "-i",
    "color=c=0x0000ff:s=640x360:d=1",
    "-frames:v",
    "1",
    join(media, "blue.png"),
  ]);
  // Black, with one white frame and a 100 ms beep both starting at exactly 1.000 s.
  await ff([
    "-f",
    "lavfi",
    "-i",
    "color=c=black:s=320x180:r=30:d=3,drawbox=c=white:t=fill:enable='between(t,1,1.02)'",
    "-f",
    "lavfi",
    "-i",
    "sine=f=1000:d=3:sample_rate=48000,volume=volume=0:enable='lt(t,1)+gte(t,1.1)'",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-pix_fmt",
    "yuv420p",
    "-c:a",
    "aac",
    "-shortest",
    join(media, "sync.mp4"),
  ]);
  // A 20 s lecture for long-running jobs.
  await ff([
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=640x360:r=30:d=20",
    "-f",
    "lavfi",
    "-i",
    "sine=f=440:d=20",
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    "-shortest",
    join(media, "long.mp4"),
  ]);
}, 120_000);

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-export-")));
});

afterEach(async () => {
  await service?.handle.close();
  service = undefined;
  await rm(workspace, { recursive: true, force: true });
});

async function start(launcher?: RenderWorkerLauncher, ffmpegPath?: string): Promise<ProjectApi> {
  service = await startProjectService(
    { dataRoot: join(workspace, "data") },
    {
      autosave: { timers: new FakeClock(Date.now()) },
      assetImport: { mediaRoots: [media, workspace] },
      renders: {
        launcher:
          launcher ??
          createForkedRenderWorkerLauncher({
            entryPath: WORKER_ENTRY,
            tools: { ffmpegPath: ffmpegPath ?? tools!.ffmpeg, ffprobePath: tools!.ffprobe },
          }),
      },
    },
  );
  return service.api;
}

class Project {
  public snapshot: ProjectSnapshotV1;
  public constructor(
    private readonly api: ProjectApi,
    snapshot: ProjectSnapshotV1,
  ) {
    this.snapshot = snapshot;
  }

  public static async create(api: ProjectApi): Promise<Project> {
    const snapshot = (
      await api.service.createProject(
        {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          name: "Export lesson",
          autosaveInactivityMs: 600_000,
        },
        key("create"),
      )
    ).body.snapshot;
    return new Project(api, snapshot);
  }

  public async importFile(path: string): Promise<string> {
    const result = await this.api.service.importAssets(this.snapshot.projectId, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      sourceUris: [path],
      idempotencyKey: key("import"),
    });
    const asset = result.body.accepted[0]?.asset;
    if (asset === undefined)
      throw new Error(`Import failed: ${JSON.stringify(result.body.rejected)}`);
    this.snapshot = this.api.service.loadProject(this.snapshot.projectId);
    return asset.id;
  }

  public apply(
    command: Parameters<ProjectApi["service"]["applyCommand"]>[1]["envelope"]["command"],
  ): void {
    const id = key("cmd");
    this.snapshot = this.api.service.applyCommand(
      this.snapshot.projectId,
      {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        envelope: {
          id,
          idempotencyKey: id,
          expectedRevision: this.snapshot.revision,
          actor: "creator",
          command,
        },
      },
      id,
    ).body.snapshot;
  }

  public clip(
    id: string,
    trackId: string,
    assetId: string,
    startUs: number,
    durationUs: number,
    sourceStartUs = 0,
    gain: number | null = null,
  ): void {
    this.apply({
      type: "add_clip",
      variantId: this.snapshot.activeVariantId,
      trackId,
      clip: {
        id,
        assetId,
        timelineStartUs: startUs,
        timelineDurationUs: durationUs,
        sourceStartUs,
        sourceDurationUs: durationUs,
        transform: null,
        gain,
        generatedContent: null,
      },
    });
  }

  public caption(text: string, startUs: number, durationUs: number): void {
    this.apply({
      type: "set_caption_clips",
      variantId: this.snapshot.activeVariantId,
      trackId: "track-caption-1",
      clips: [
        {
          id: "cap",
          assetId: null,
          timelineStartUs: startUs,
          timelineDurationUs: durationUs,
          sourceStartUs: 0,
          sourceDurationUs: durationUs,
          transform: null,
          gain: null,
          generatedContent: {
            type: "caption",
            text,
            style: {
              fontFamily: "sans-serif",
              fontSizePx: 48,
              color: "#ffffff",
              backgroundColor: "#00ff00",
              align: "center",
            },
          },
        },
      ],
    });
  }

  public vertical(): void {
    this.apply({
      type: "create_variant",
      sourceVariantId: this.snapshot.activeVariantId,
      variantId: "vertical",
      aspectRatio: "9:16",
      name: "TikTok",
    });
  }

  public export(preset: "youtube" | "tiktok", fileName: string | null = null): RenderJobV1 {
    return this.api.renders.create(this.snapshot.projectId, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      projectRevision: this.snapshot.revision,
      variantId: this.snapshot.activeVariantId,
      preset,
      fileName,
      idempotencyKey: key("render"),
    }).body.render;
  }

  public get rendersFolder(): string {
    return join(workspace, "data", "projects", this.snapshot.projectId, "renders");
  }

  public get scratchFolder(): string {
    return join(workspace, "data", "projects", this.snapshot.projectId, "temporary", "renders");
  }
}

async function finished(
  api: ProjectApi,
  job: RenderJobV1,
  timeoutMs = 60_000,
): Promise<RenderJobV1> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const current = api.renders.get(job.projectId, job.id);
    if (["completed", "failed", "cancelled"].includes(current.status)) return current;
    if (Date.now() > deadline) throw new Error(`Render still ${current.status}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function rgbFrame(
  path: string,
  atSeconds: number,
  width: number,
  height: number,
): Promise<Buffer> {
  const { stdout } = await run(
    tools!.ffmpeg,
    [
      "-nostdin",
      "-loglevel",
      "error",
      "-ss",
      String(atSeconds),
      "-i",
      path,
      "-frames:v",
      "1",
      "-vf",
      `scale=${String(width)}:${String(height)}`,
      "-f",
      "rawvideo",
      "-pix_fmt",
      "rgb24",
      "pipe:1",
    ],
    { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
  );
  return stdout;
}

function pixel(frame: Buffer, width: number, x: number, y: number): [number, number, number] {
  const offset = (Math.round(y) * width + Math.round(x)) * 3;
  return [frame[offset] ?? 0, frame[offset + 1] ?? 0, frame[offset + 2] ?? 0];
}

function expectColour(
  actual: [number, number, number],
  expected: [number, number, number],
  where: string,
): void {
  const diff = Math.max(...actual.map((value, index) => Math.abs(value - (expected[index] ?? 0))));
  expect(diff, `${where}: got ${actual.join(",")}, wanted ${expected.join(",")}`).toBeLessThan(40);
}

async function expectGolden(
  name: string,
  path: string,
  width: number,
  height: number,
): Promise<void> {
  const thumb = await rgbFrame(path, 0.5, width, height);
  const file = join(GOLDEN_DIR, `${name}.json`);
  if (process.env["UPDATE_GOLDENS"] === "1" || !existsSync(file)) {
    await mkdir(GOLDEN_DIR, { recursive: true });
    await writeFile(
      file,
      `${JSON.stringify({ width, height, rgb24: thumb.toString("base64") })}\n`,
    );
    if (process.env["UPDATE_GOLDENS"] !== "1")
      throw new Error(`Golden ${name} was missing and has been written; run again.`);
    return;
  }
  const golden = JSON.parse(await readFile(file, "utf8")) as { rgb24: string };
  const expected = Buffer.from(golden.rgb24, "base64");
  expect(expected.length).toBe(thumb.length);
  let total = 0;
  for (let index = 0; index < thumb.length; index += 1)
    total += Math.abs((thumb[index] ?? 0) - (expected[index] ?? 0));
  // Mean difference per channel; font rendering and encoder noise stay well below this.
  expect(total / thumb.length).toBeLessThan(6);
}

async function probe(path: string) {
  const { stdout } = await run(tools!.ffprobe, [
    "-v",
    "error",
    "-show_entries",
    "stream=codec_name,profile,width,height,pix_fmt,r_frame_rate,sample_rate,channels:format=duration,format_name",
    "-of",
    "json",
    path,
  ]);
  return JSON.parse(stdout) as {
    streams: Record<string, unknown>[];
    format: { duration: string; format_name: string };
  };
}

/** Byte offset of a top-level MP4 box, or -1. */
function boxOffset(bytes: Buffer, type: string): number {
  let offset = 0;
  while (offset + 8 <= bytes.length) {
    const size = bytes.readUInt32BE(offset);
    if (bytes.toString("latin1", offset + 4, offset + 8) === type) return offset;
    if (size < 8) return -1;
    offset += size;
  }
  return -1;
}

function ffmpegProcessesUsing(fragment: string): number[] {
  if (!existsSync("/proc")) return [];
  const found: number[] = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    try {
      const cmdline = readFileSync(join("/proc", entry, "cmdline"), "latin1");
      if (cmdline.includes(fragment) && cmdline.includes("ffmpeg")) found.push(Number(entry));
    } catch {
      // The process ended while we looked.
    }
  }
  return found;
}

describe.skipIf(!enabled)("platform exports", () => {
  it("renders the YouTube picture-in-picture layout like the Preview, with a valid probe", async () => {
    const api = await start();
    const project = await Project.create(api);
    const red = await project.importFile(join(media, "red.png"));
    const blue = await project.importFile(join(media, "blue.png"));
    project.clip("slides", "track-video-1", red, 0, 2 * S);
    project.apply({
      type: "add_track",
      variantId: project.snapshot.activeVariantId,
      track: { id: "track-video-2", kind: "video", order: 1, rippleEnabled: false },
    });
    project.clip("presenter", "track-video-2", blue, 0, 2 * S);
    project.caption("Halves", 0, 2 * S);
    project.apply(
      buildLayoutCommand(
        project.snapshot,
        project.snapshot.activeVariantId,
        "youtube_picture_in_picture",
        { main: ["slides"], presenter: ["presenter"], captions: [] },
      ),
    );
    const job = await finished(api, project.export("youtube", "pip"));
    expect(job).toMatchObject({ status: "completed", fileName: "pip.mp4" });
    const path = join(project.rendersFolder, "pip.mp4");

    const frame = await rgbFrame(path, 0.5, 1920, 1080);
    expectColour(pixel(frame, 1920, 200, 200), [255, 0, 0], "slides");
    expectColour(pixel(frame, 1920, 1593, 875), [0, 0, 255], "presenter inset");
    expectColour(pixel(frame, 1920, 1880, 1060), [255, 0, 0], "outside the inset");
    // The caption box (green) sits with its bottom 8% above the frame's bottom edge.
    expectColour(pixel(frame, 1920, 960, 1080 * 0.92 - 6), [0, 255, 0], "caption box");
    expectColour(pixel(frame, 1920, 960, 1080 * 0.92 + 20), [255, 0, 0], "below the caption");
    await expectGolden("youtube-pip", path, 48, 27);

    const info = await probe(path);
    expect(info.streams).toEqual([
      expect.objectContaining({
        codec_name: "h264",
        profile: "High",
        width: 1920,
        height: 1080,
        pix_fmt: "yuv420p",
        r_frame_rate: "30/1",
      }),
      expect.objectContaining({
        codec_name: "aac",
        profile: "LC",
        sample_rate: "48000",
        channels: 2,
      }),
    ]);
    expect(info.format.format_name).toContain("mp4");
    expect(Math.abs(Number(info.format.duration) - 2)).toBeLessThan(0.1);
    const bytes = await readFile(path);
    expect(boxOffset(bytes, "moov")).toBeGreaterThan(0);
    expect(boxOffset(bytes, "moov")).toBeLessThan(boxOffset(bytes, "mdat"));
  }, 90_000);

  it("renders the TikTok vertical split layout like the Preview, with a valid probe", async () => {
    const api = await start();
    const project = await Project.create(api);
    const red = await project.importFile(join(media, "red.png"));
    const blue = await project.importFile(join(media, "blue.png"));
    project.clip("slides", "track-video-1", red, 0, 2 * S);
    project.apply({
      type: "add_track",
      variantId: project.snapshot.activeVariantId,
      track: { id: "track-video-2", kind: "video", order: 1, rippleEnabled: false },
    });
    project.clip("presenter", "track-video-2", blue, 0, 2 * S);
    project.caption("Halves", 0, 2 * S);
    project.vertical();
    project.apply(
      buildLayoutCommand(project.snapshot, "vertical", "tiktok_split", {
        main: ["slides"],
        presenter: ["presenter"],
        captions: ["cap"],
      }),
    );
    const job = await finished(api, project.export("tiktok", "split"));
    expect(job.status).toBe("completed");
    const path = join(project.rendersFolder, "split.mp4");

    const frame = await rgbFrame(path, 0.5, 1080, 1920);
    expectColour(pixel(frame, 1080, 540, 300), [255, 0, 0], "slides in the top half");
    expectColour(pixel(frame, 1080, 540, 80), [0, 0, 0], "above the slides");
    expectColour(pixel(frame, 1080, 540, 1500), [0, 0, 255], "presenter in the bottom half");
    expectColour(pixel(frame, 1080, 40, 1900), [0, 0, 255], "presenter fills the half");
    // Caption at the seam: anchored 12 px above (0.92 - 0.42) of the height.
    expectColour(pixel(frame, 1080, 540, 1920 * 0.5 - 6), [0, 255, 0], "caption box at the seam");
    await expectGolden("tiktok-split", path, 27, 48);

    const info = await probe(path);
    expect(info.streams).toEqual([
      expect.objectContaining({
        codec_name: "h264",
        profile: "High",
        width: 1080,
        height: 1920,
        pix_fmt: "yuv420p",
        r_frame_rate: "30/1",
      }),
      expect.objectContaining({
        codec_name: "aac",
        profile: "LC",
        sample_rate: "48000",
        channels: 2,
      }),
    ]);
    const bytes = await readFile(path);
    expect(boxOffset(bytes, "moov")).toBeLessThan(boxOffset(bytes, "mdat"));
  }, 90_000);

  for (const preset of ["youtube", "tiktok"] as const) {
    it(`keeps picture and sound in sync after trimming and moving (${preset})`, async () => {
      const api = await start();
      const project = await Project.create(api);
      const sync = await project.importFile(join(media, "sync.mp4"));
      // Source 0.25-2.75 s placed at 0.5 s: the flash and beep (source 1.0 s) land at 1.25 s.
      project.clip("sync", "track-video-1", sync, 500_000, 2_500_000, 250_000, 1);
      if (preset === "tiktok") project.vertical();
      const job = await finished(api, project.export(preset, `sync-${preset}`));
      expect(job.status).toBe("completed");
      const path = join(project.rendersFolder, `sync-${preset}.mp4`);

      const { stdout: gray } = await run(
        tools!.ffmpeg,
        [
          "-nostdin",
          "-loglevel",
          "error",
          "-i",
          path,
          "-vf",
          "scale=16:16,format=gray",
          "-f",
          "rawvideo",
          "pipe:1",
        ],
        { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 },
      );
      let flashFrame = -1;
      for (let index = 0; index * 256 < gray.length; index += 1) {
        const frame = gray.subarray(index * 256, (index + 1) * 256);
        if (frame.reduce((sum, value) => sum + value, 0) / 256 > 60) {
          flashFrame = index;
          break;
        }
      }
      const videoAt = flashFrame / 30;
      const { stdout: pcm } = await run(
        tools!.ffmpeg,
        [
          "-nostdin",
          "-loglevel",
          "error",
          "-i",
          path,
          "-ac",
          "1",
          "-ar",
          "48000",
          "-f",
          "s16le",
          "pipe:1",
        ],
        { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
      );
      let beepSample = -1;
      for (let index = 0; index + 1 < pcm.length; index += 2) {
        if (Math.abs(pcm.readInt16LE(index)) > 1_000) {
          beepSample = index / 2;
          break;
        }
      }
      const audioAt = beepSample / 48_000;
      expect(flashFrame).toBeGreaterThan(0);
      expect(Math.abs(videoAt - 1.25)).toBeLessThanOrEqual(1 / 30 + 0.001);
      expect(Math.abs(audioAt - 1.25)).toBeLessThan(0.025);
      // Within one frame of each other.
      expect(Math.abs(audioAt - videoAt)).toBeLessThanOrEqual(1 / 30 + 0.01);
    }, 90_000);
  }

  it("ends every cancellation race in a clean state", async () => {
    const api = await start();
    const project = await Project.create(api);
    const long = await project.importFile(join(media, "long.mp4"));
    project.clip("lecture", "track-video-1", long, 0, 20 * S, 0, 1);
    const before = api.service.loadProject(project.snapshot.projectId);
    for (const [index, delayMs] of [0, 5, 60, 250, 800].entries()) {
      const job = project.export("youtube", `race-${String(index)}`);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      api.renders.cancel(project.snapshot.projectId, job.id);
      const end = await finished(api, job);
      expect(end.status, `cancel after ${String(delayMs)} ms`).toBe("cancelled");
      expect(existsSync(join(project.rendersFolder, `race-${String(index)}.mp4`))).toBe(false);
    }
    expect(existsSync(project.scratchFolder) ? await readdir(project.scratchFolder) : []).toEqual(
      [],
    );
    expect(ffmpegProcessesUsing(project.scratchFolder)).toEqual([]);
    expect(api.service.loadProject(project.snapshot.projectId)).toEqual(before);

    // Cancelling a finished export is refused and keeps the file.
    project.apply({
      type: "trim_clip",
      variantId: project.snapshot.activeVariantId,
      trackId: "track-video-1",
      clipId: "lecture",
      timelineStartUs: 0,
      timelineDurationUs: S,
      sourceStartUs: 0,
      sourceDurationUs: S,
    });
    const done = await finished(api, project.export("youtube", "kept"));
    expect(done.status).toBe("completed");
    expect(() => api.renders.cancel(project.snapshot.projectId, done.id)).toThrow(
      /already finished/,
    );
    expect(existsSync(join(project.rendersFolder, "kept.mp4"))).toBe(true);
  }, 120_000);

  it("reports a worker crash and leaves no FFmpeg running", async () => {
    const entry = join(workspace, "crashing-worker.mjs");
    // Runs the real worker, then dies abruptly while FFmpeg is encoding.
    await writeFile(
      entry,
      `/* global process, setTimeout */\nimport ${JSON.stringify(WORKER_ENTRY)};\nprocess.on("message", () => setTimeout(() => process.kill(process.pid, "SIGKILL"), 700));\n`,
    );
    const api = await start(
      createForkedRenderWorkerLauncher({
        entryPath: entry,
        tools: { ffmpegPath: tools!.ffmpeg, ffprobePath: tools!.ffprobe },
      }),
    );
    const project = await Project.create(api);
    const long = await project.importFile(join(media, "long.mp4"));
    project.clip("lecture", "track-video-1", long, 0, 20 * S, 0, 1);
    const job = await finished(api, project.export("youtube", "crash"));
    expect(job).toMatchObject({
      status: "failed",
      errorCode: RENDER_ERROR_CODES.crashed,
      errorMessage: "The export stopped unexpectedly. Your project is unchanged; export again.",
    });
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(ffmpegProcessesUsing(project.scratchFolder)).toEqual([]);
    expect(existsSync(project.scratchFolder) ? await readdir(project.scratchFolder) : []).toEqual(
      [],
    );
    expect(existsSync(join(project.rendersFolder, "crash.mp4"))).toBe(false);
  }, 90_000);

  it("reports a full disk with what to do", async () => {
    // An FFmpeg stand-in that fails the way a full disk does, for the encode only.
    const wrapper = join(workspace, "ffmpeg-disk-full");
    await writeFile(
      wrapper,
      `#!/bin/sh\ncase "$*" in *-filter_complex*) echo "[out#0/mp4] Error writing trailer: No space left on device" >&2; exit 1;; esac\nexec ${JSON.stringify(tools!.ffmpeg)} "$@"\n`,
    );
    await chmod(wrapper, 0o755);
    const api = await start(undefined, wrapper);
    const project = await Project.create(api);
    const red = await project.importFile(join(media, "red.png"));
    project.clip("slides", "track-video-1", red, 0, S);
    const before = api.service.loadProject(project.snapshot.projectId);
    const job = await finished(api, project.export("youtube", "full"));
    expect(job).toMatchObject({
      status: "failed",
      errorCode: RENDER_ERROR_CODES.diskFull,
      errorMessage:
        "There is not enough disk space to write the video. Free some space, then export again.",
    });
    expect(existsSync(join(project.rendersFolder, "full.mp4"))).toBe(false);
    expect(api.service.loadProject(project.snapshot.projectId)).toEqual(before);
  }, 60_000);

  it("reports a source file that disappeared after the export was queued", async () => {
    const copy = join(workspace, "lecture copy.mp4");
    await writeFile(copy, await readFile(join(media, "sync.mp4")));
    const real = createForkedRenderWorkerLauncher({
      entryPath: WORKER_ENTRY,
      tools: { ffmpegPath: tools!.ffmpeg, ffprobePath: tools!.ffprobe },
    });
    const api = await start({
      launch: (job, onProgress) => {
        rmSync(copy, { force: true });
        return real.launch(job, onProgress);
      },
    });
    const project = await Project.create(api);
    const asset = await project.importFile(copy);
    project.clip("lecture", "track-video-1", asset, 0, 2 * S, 0, 1);
    const job = await finished(api, project.export("youtube", "missing"));
    expect(job).toMatchObject({
      status: "failed",
      errorCode: RENDER_ERROR_CODES.inputMissing,
      errorMessage:
        "A media file used in the timeline is missing or cannot be read. Relink it, then export again.",
    });
    expect(existsSync(join(project.rendersFolder, "missing.mp4"))).toBe(false);
  }, 60_000);
});
