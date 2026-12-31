import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { ProjectSnapshotV1 } from "@opencut/contracts";
import {
  createMediaProcessAdapters,
  MEDIA_PROCESS_ERROR_CODES,
  MediaProcessError,
  resolveMediaExecutable,
} from "@opencut/media-process";
import { compileRenderGraph, EXPORT_PRESETS, type ExportPresetId } from "@opencut/render-graph";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { RENDER_ERROR_CODES, toRenderError } from "./errors.js";
import { runRenderJob } from "./job-runner.js";
import { createForkedRenderWorkerLauncher } from "./launcher.js";
import {
  RenderWorkerJobSchema,
  type RenderWorkerJob,
  type RenderWorkerProgress,
} from "./protocol.js";

const S = 1_000_000;
/** The compiled worker entry; built by `npm run build`. */
const COMPILED_ENTRY = fileURLToPath(new URL("../dist/worker-main.js", import.meta.url));
const ffmpegAvailable = await Promise.all([
  resolveMediaExecutable("ffmpeg"),
  resolveMediaExecutable("ffprobe"),
]).then(
  () => true,
  () => false,
);

let workspace: string;
let source: string;

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-render-worker-")));
  await mkdir(join(workspace, "media"));
  source = join(workspace, "media", "clip.webm");
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

async function makeSource(seconds = 3): Promise<void> {
  await promisify(execFile)(await resolveMediaExecutable("ffmpeg"), [
    "-nostdin",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    `testsrc2=s=320x180:d=${String(seconds)}:r=30`,
    "-f",
    "lavfi",
    "-i",
    `sine=f=440:d=${String(seconds)}`,
    "-c:v",
    "libx264",
    "-preset",
    "ultrafast",
    "-c:a",
    "aac",
    "-shortest",
    "-f",
    "matroska",
    source,
  ]);
}

function snapshot(durationUs: number, aspect: "16:9" | "9:16" = "16:9"): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("render-worker");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "clip",
    kind: "video",
    sourceUri: pathToFileURL(source).href,
    probe: {
      format: "matroska,webm",
      durationUs: 60 * S,
      sizeBytes: 1,
      streams: [
        {
          index: 0,
          kind: "video",
          codec: "vp9",
          durationUs: 60 * S,
          width: 320,
          height: 180,
          frameRate: 30,
          sampleRate: null,
          channels: null,
        },
        {
          index: 1,
          kind: "audio",
          codec: "opus",
          durationUs: 60 * S,
          width: null,
          height: null,
          frameRate: null,
          sampleRate: 48_000,
          channels: 2,
        },
      ],
    },
  });
  builder.withTrack("video", { id: "v" });
  builder.withClip("v", "clip", {
    id: "shot",
    timelineStartUs: 0,
    timelineDurationUs: durationUs,
    sourceStartUs: 0,
    sourceDurationUs: durationUs,
    gain: 1,
  });
  const built = builder.build() as ProjectSnapshotV1;
  const variant = built.variants[built.activeVariantId]!;
  return {
    ...built,
    variants: {
      [variant.id]: {
        ...variant,
        aspectRatio: aspect,
        safeZonePreset: aspect === "16:9" ? "youtube" : "tiktok",
      },
    },
  };
}

function directories() {
  const projectRoot = join(workspace, "projects", "p1");
  return {
    projectRoot,
    temporaryRoot: join(projectRoot, "temporary"),
    renderOutputRoot: join(projectRoot, "renders"),
  };
}

function job(
  durationUs = 2 * S,
  preset: ExportPresetId = "youtube",
  fileName = "lesson.mp4",
  jobId = "render-1",
  stillAtUs?: number,
): RenderWorkerJob {
  const dirs = directories();
  const graph = compileRenderGraph(snapshot(durationUs, preset === "youtube" ? "16:9" : "9:16"), {
    preset: {
      ...EXPORT_PRESETS[preset],
      video: { ...EXPORT_PRESETS[preset].video, speed: "ultrafast" },
    },
    outputPath: join(dirs.renderOutputRoot, fileName),
    renderRoot: dirs.renderOutputRoot,
    ...(stillAtUs === undefined ? {} : { stillAtUs }),
  });
  return RenderWorkerJobSchema.parse({
    protocolVersion: 1,
    jobId,
    projectId: "p1",
    graph: JSON.parse(JSON.stringify(graph)) as unknown,
    directories: dirs,
    mediaRoots: [join(workspace, "media")],
    workDirectory: join(dirs.temporaryRoot, "renders", jobId),
    timeoutMs: 120_000,
  });
}

describe("errors", () => {
  it("turns failures into actionable codes without FFmpeg output", () => {
    const diagnostics = {
      tool: "ffmpeg" as const,
      exitCode: 1,
      signal: null,
      stderrTail: "av_interleaved_write_frame(): No space left on device",
      stderrTruncated: false,
    };
    expect(
      toRenderError(new MediaProcessError(MEDIA_PROCESS_ERROR_CODES.nonZeroExit, "x", diagnostics))
        .code,
    ).toBe(RENDER_ERROR_CODES.diskFull);
    expect(toRenderError(Object.assign(new Error("full"), { code: "ENOSPC" })).code).toBe(
      RENDER_ERROR_CODES.diskFull,
    );
    expect(
      toRenderError(new MediaProcessError(MEDIA_PROCESS_ERROR_CODES.binaryMissing, "x")).code,
    ).toBe(RENDER_ERROR_CODES.binaryMissing);
    expect(
      toRenderError(new MediaProcessError(MEDIA_PROCESS_ERROR_CODES.inputMissing, "x")).message,
    ).toMatch(/Relink it/);
    expect(toRenderError(new Error("boom"))).toEqual({
      code: RENDER_ERROR_CODES.internal,
      message: "The export failed because of an unexpected error. Export again.",
    });
  });
});

describe.skipIf(!ffmpegAvailable)("runRenderJob with real FFmpeg", () => {
  it("renders, verifies, and moves the video into place, leaving no scratch files", async () => {
    await makeSource();
    const spec = job(2 * S, "tiktok");
    const progress: RenderWorkerProgress[] = [];
    const output = await runRenderJob(spec, {
      media: createMediaProcessAdapters(),
      onProgress: (item) => progress.push(item),
    });
    expect(output).toMatchObject({
      path: join(directories().renderOutputRoot, "lesson.mp4"),
      width: 1080,
      height: 1920,
    });
    expect(Math.abs(output.durationUs - 2 * S)).toBeLessThan(100_000);
    expect(output.sizeBytes).toBeGreaterThan(0);
    expect(progress.map((item) => item.phase)).toEqual(
      expect.arrayContaining(["preparing", "rendering", "verifying"]),
    );
    expect(progress.at(-1)).toMatchObject({ phase: "verifying", percent: 100 });
    const percents = progress.map((item) => item.percent);
    expect([...percents].sort((a, b) => a - b)).toEqual(percents);
    expect(existsSync(spec.workDirectory)).toBe(false);

    // The same name again is refused, and the existing file is kept.
    const again = runRenderJob(job(2 * S, "tiktok", "lesson.mp4", "render-2"), {
      media: createMediaProcessAdapters(),
    });
    await expect(again).rejects.toMatchObject({ code: RENDER_ERROR_CODES.outputExists });
    expect(existsSync(output.path)).toBe(true);
  }, 60_000);

  it("saves one frame as a PNG picture of the preset's size", async () => {
    await makeSource(3);
    const spec = job(3 * S, "youtube", "frame.png", "render-still", 1_500_000);
    const output = await runRenderJob(spec, { media: createMediaProcessAdapters() });
    expect(output).toMatchObject({
      path: join(directories().renderOutputRoot, "frame.png"),
      width: 1920,
      height: 1080,
      durationUs: 0,
    });
    const { stdout } = await promisify(execFile)(await resolveMediaExecutable("ffprobe"), [
      ...["-v", "error", "-show_entries", "stream=codec_name,width,height"],
      ...["-of", "csv=p=0", output.path],
    ]);
    expect(stdout.trim()).toBe("png,1920,1080");
    expect(existsSync(spec.workDirectory)).toBe(false);
    expect(await readdir(directories().renderOutputRoot)).toEqual(["frame.png"]);
  }, 60_000);

  it("stops on cancellation without leaving a partial video", async () => {
    await makeSource(30);
    const spec = job(30 * S);
    const started = Date.now();
    const controller = new AbortController();
    const run = runRenderJob(spec, {
      media: createMediaProcessAdapters(),
      signal: controller.signal,
      onProgress: (item) => {
        if (item.phase === "rendering" && item.percent > 3 && !controller.signal.aborted)
          controller.abort();
      },
    });
    await expect(run).rejects.toMatchObject({ code: MEDIA_PROCESS_ERROR_CODES.cancelled });
    // FFmpeg gets a graceful stop, so cancelling takes well under its 5 s grace time.
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(existsSync(spec.workDirectory)).toBe(false);
    expect(
      existsSync(directories().renderOutputRoot)
        ? await readdir(directories().renderOutputRoot)
        : [],
    ).toEqual([]);
  }, 60_000);

  it("discards output that does not match the preset", async () => {
    await makeSource();
    const spec = job();
    const media = createMediaProcessAdapters();
    const wrong = {
      ffmpeg: media.ffmpeg,
      probe: async (request: Parameters<typeof media.probe>[0]) => {
        const probe = await media.probe(request);
        return {
          ...probe,
          streams: probe.streams.map((stream) =>
            stream.kind === "video" ? { ...stream, width: 1280 } : stream,
          ),
        };
      },
    };
    await expect(runRenderJob(spec, { media: wrong })).rejects.toMatchObject({
      code: RENDER_ERROR_CODES.outputInvalid,
    });
    expect(existsSync(join(directories().renderOutputRoot, "lesson.mp4"))).toBe(false);
    expect(existsSync(spec.workDirectory)).toBe(false);
  }, 60_000);
});

describe("runRenderJob checks", () => {
  it("refuses a scratch folder outside the temporary root and graphs that do not validate", async () => {
    await writeFile(source, "x");
    const outside = { ...job(), workDirectory: join(workspace, "elsewhere") };
    const media = {
      ffmpeg: () => Promise.reject(new Error("must not run")),
      probe: () => Promise.reject(new Error("must not run")),
    };
    await expect(runRenderJob(outside, { media })).rejects.toMatchObject({
      code: RENDER_ERROR_CODES.invalidJob,
    });
    const spec = job();
    const escaped = {
      ...spec,
      graph: {
        ...spec.graph,
        nodes: spec.graph.nodes.map((node) =>
          node.type === "encode" ? { ...node, outputPath: join(workspace, "stolen.mp4") } : node,
        ),
      },
    };
    const error = await runRenderJob(escaped, { media }).catch((caught: unknown) => caught);
    expect(toRenderError(error).code).toBe(RENDER_ERROR_CODES.invalidJob);
  });

  it("reports a full disk from FFmpeg and removes the scratch folder", async () => {
    await writeFile(source, "x");
    const spec = job();
    const media = {
      ffmpeg: () =>
        Promise.reject(
          new MediaProcessError(MEDIA_PROCESS_ERROR_CODES.nonZeroExit, "failed", {
            tool: "ffmpeg",
            exitCode: 1,
            signal: null,
            stderrTail: "Error writing trailer: No space left on device",
            stderrTruncated: false,
          }),
        ),
      probe: () => Promise.reject(new Error("must not run")),
    };
    const error = await runRenderJob(spec, { media }).catch((caught: unknown) => caught);
    expect(toRenderError(error).code).toBe(RENDER_ERROR_CODES.diskFull);
    expect(existsSync(spec.workDirectory)).toBe(false);
  });
});

describe("forked launcher", () => {
  async function script(body: string): Promise<string> {
    const path = join(workspace, `worker-${String(Math.random()).slice(2)}.mjs`);
    await writeFile(path, `/* global process, setInterval */\n${body}`);
    return path;
  }

  it("reports a worker that exits without a result as a crash", async () => {
    await writeFile(source, "x");
    const entryPath = await script("process.on('message', () => process.exit(7));");
    const run = createForkedRenderWorkerLauncher({ entryPath }).launch(job(), () => undefined);
    expect(await run.outcome).toEqual({
      status: "failed",
      error: expect.objectContaining({ code: RENDER_ERROR_CODES.crashed }) as unknown,
    });
  });

  it("kills a worker that ignores cancellation after the grace time", async () => {
    await writeFile(source, "x");
    const entryPath = await script(
      "process.on('message', () => undefined); setInterval(() => undefined, 1000);",
    );
    const run = createForkedRenderWorkerLauncher({ entryPath, cancelGraceMs: 200 }).launch(
      job(),
      () => undefined,
    );
    const started = Date.now();
    run.cancel();
    expect(await run.outcome).toEqual({ status: "cancelled" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("stops a worker that sends an invalid message", async () => {
    await writeFile(source, "x");
    const entryPath = await script(
      "process.on('message', () => process.send({ type: 'completed', jobId: 'other', output: {} }));",
    );
    const run = createForkedRenderWorkerLauncher({ entryPath }).launch(job(), () => undefined);
    expect(await run.outcome).toMatchObject({
      status: "failed",
      error: { code: RENDER_ERROR_CODES.protocolError },
    });
  });

  it.skipIf(!ffmpegAvailable || !existsSync(COMPILED_ENTRY))(
    "runs a real job in the compiled worker",
    async () => {
      await makeSource();
      const progress: RenderWorkerProgress[] = [];
      const run = createForkedRenderWorkerLauncher({
        entryPath: COMPILED_ENTRY,
        tools: {
          ffmpegPath: await resolveMediaExecutable("ffmpeg"),
          ffprobePath: await resolveMediaExecutable("ffprobe"),
        },
      }).launch(job(), (item) => progress.push(item));
      const outcome = await run.outcome;
      expect(outcome).toMatchObject({ status: "completed", output: { width: 1920, height: 1080 } });
      expect(progress.length).toBeGreaterThan(0);
    },
    60_000,
  );
});
