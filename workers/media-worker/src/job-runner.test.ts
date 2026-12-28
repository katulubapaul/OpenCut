import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  createMediaProcessAdapters,
  MEDIA_PROCESS_ERROR_CODES,
  type MediaProcessAdapters,
} from "@opencut/media-process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  createFakeSpawn,
  type FakeProcessScript,
  type FakeSpawnCall,
} from "../../../packages/media-process/src/testing/fake-spawn.js";
import {
  createTestWorkspace,
  type TestWorkspace,
} from "../../../packages/media-process/src/testing/workspace.js";
import { MEDIA_WORKER_ERROR_CODES, toMediaWorkerError } from "./errors.js";
import { runMediaJob } from "./job-runner.js";
import {
  MediaWorkerJobSchema,
  type MediaJobSettings,
  type MediaWorkerJob,
  type MediaWorkerProgress,
} from "./protocol.js";

const SOURCE_BYTES = "original source bytes";

let ws: TestWorkspace;
let input: string;
let calls: FakeSpawnCall[];

beforeEach(async () => {
  ws = await createTestWorkspace();
  input = join(ws.mediaRoot, "lesson; $(rm -rf) 'quoted'.mp4");
  await writeFile(input, SOURCE_BYTES);
});

afterEach(async () => {
  await ws.cleanup();
});

async function media(script: FakeProcessScript): Promise<MediaProcessAdapters> {
  const fake = createFakeSpawn(script);
  calls = fake.calls;
  return createMediaProcessAdapters({
    ffmpegPath: await ws.writeFakeExecutable("ffmpeg"),
    environment: { PATH: ws.binRoot },
    spawn: fake.spawn,
  });
}

function outputArg(call: FakeSpawnCall): string {
  return (call.args.at(-1) ?? "").replace(/^file:/, "");
}

/** Writes `bytes` to the requested output and reports progress like `-progress pipe:1`. */
function succeed(bytes: Uint8Array | string = "encoded"): FakeProcessScript {
  return (child, call) => {
    void (async () => {
      if (call.args.includes("-progress")) {
        child.stdout.write("out_time_us=500000\nprogress=continue\n");
        child.stdout.write("out_time_us=2000000\nprogress=end\n");
      }
      await writeFile(outputArg(call), bytes);
      await child.exit(0);
    })();
  };
}

const PROXY: MediaJobSettings = {
  operation: "proxy",
  width: 1280,
  height: 720,
  maxFrameRate: 30,
  includeAudio: true,
};

function job(settings: MediaJobSettings, overrides: Partial<MediaWorkerJob> = {}): MediaWorkerJob {
  const extension =
    settings.operation === "proxy"
      ? ".mp4"
      : settings.operation === "thumbnail"
        ? ".jpg"
        : settings.operation === "waveform"
          ? ".json"
          : ".wav";
  return MediaWorkerJobSchema.parse({
    protocolVersion: 1,
    jobId: "job-1",
    projectId: "project_1",
    assetId: "asset-1",
    inputPath: input,
    outputPath: join(
      settings.operation === "audio_extraction" ? ws.temporaryRoot : ws.proxyRoot,
      `asset-1-job-1${extension}`,
    ),
    workDirectory: join(ws.temporaryRoot, "media-jobs", "job-1-1"),
    directories: {
      projectRoot: ws.projectRoot,
      temporaryRoot: ws.temporaryRoot,
      proxyRoot: ws.proxyRoot,
      renderOutputRoot: ws.renderOutputRoot,
    },
    mediaRoots: [ws.mediaRoot],
    sourceDurationUs: 2_000_000,
    settings,
    timeoutMs: 60_000,
    ...overrides,
  });
}

async function failureOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return toMediaWorkerError(error);
  }
  throw new Error("Expected the job to fail.");
}

describe("runMediaJob", () => {
  it("transcodes a proxy into the proxy root atomically and reports mapped progress", async () => {
    const adapters = await media(succeed());
    const progress: MediaWorkerProgress[] = [];
    const spec = job(PROXY);

    const output = await runMediaJob(spec, {
      media: adapters,
      onProgress: (update) => progress.push(update),
    });

    expect(output).toMatchObject({
      mimeType: "video/mp4",
      sizeBytes: "encoded".length,
      width: 1280,
      height: 720,
      durationUs: 2_000_000,
    });
    expect(fileURLToPath(output.uri)).toBe(spec.outputPath);
    expect(await readFile(spec.outputPath, "utf8")).toBe("encoded");
    // FFmpeg wrote a partial file inside the work directory, which is gone afterwards.
    expect(outputArg(calls[0]!)).toBe(join(spec.workDirectory, "output.partial.mp4"));
    expect(existsSync(spec.workDirectory)).toBe(false);
    expect(await readFile(input, "utf8")).toBe(SOURCE_BYTES);

    const args = calls[0]?.args ?? [];
    expect(calls[0]?.options.shell).toBe(false);
    expect(args).toContain("-progress");
    expect(args).toEqual(
      expect.arrayContaining(["-vf", "scale=1280:720:flags=bicubic,fps=30,format=yuv420p"]),
    );
    expect(args).toEqual(expect.arrayContaining(["-c:v", "libx264", "-c:a", "aac", "-f", "mp4"]));
    expect(args).toContain(`file:${input}`);
    expect(progress.map(({ percent, phase }) => [percent, phase])).toEqual([
      [0, "starting"],
      [25, "transcoding"],
      [100, "transcoding"],
      [100, "completed"],
    ]);
  });

  it("extracts a thumbnail and 16 kHz mono WAV with the expected arguments", async () => {
    const adapters = await media(succeed());

    const thumbnail = await runMediaJob(
      job({ operation: "thumbnail", atUs: 200_000, width: 320, height: 180 }),
      { media: adapters },
    );
    const audio = await runMediaJob(
      job({ operation: "audio_extraction", sampleRate: 16_000, channels: 1 }),
      { media: adapters },
    );

    expect(thumbnail).toMatchObject({ mimeType: "image/jpeg", width: 320, durationUs: null });
    expect(calls[0]?.args).toEqual(expect.arrayContaining(["-ss", "0.200000", "-frames:v", "1"]));
    expect(calls[0]?.args).not.toContain("-progress");
    expect(audio).toMatchObject({ mimeType: "audio/wav", width: null, durationUs: 2_000_000 });
    expect(fileURLToPath(audio.uri).startsWith(ws.temporaryRoot)).toBe(true);
    expect(calls[1]?.args).toEqual(
      expect.arrayContaining(["-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", "-f", "wav"]),
    );
  });

  it("computes waveform peaks from decoded 16-bit samples", async () => {
    const samples = Int16Array.from([0, 100, -200, 300, -50, 32_767, -32_768]);
    const adapters = await media(succeed(new Uint8Array(samples.buffer)));
    const spec = job({ operation: "waveform", sampleRate: 8_000, samplesPerPixel: 3 });

    const output = await runMediaJob(spec, { media: adapters });

    expect(output.mimeType).toBe("application/json");
    expect(JSON.parse(await readFile(spec.outputPath, "utf8"))).toEqual({
      version: 2,
      channels: 1,
      sample_rate: 8_000,
      samples_per_pixel: 3,
      bits: 16,
      length: 3,
      data: [-200, 100, -50, 32_767, -32_768, -32_768],
    });
    expect(calls[0]?.args).toEqual(expect.arrayContaining(["-f", "s16le", "-ar", "8000"]));
  });

  it("removes partial output when cancelled and never writes the final file", async () => {
    const controller = new AbortController();
    const adapters = await media((child, call) => {
      void (async () => {
        await writeFile(outputArg(call), "partial");
        child.stdin?.on("finish", () => void child.exit(255));
        controller.abort();
      })();
    });
    const spec = job(PROXY);

    const error = await failureOf(
      runMediaJob(spec, { media: adapters, signal: controller.signal }),
    );

    expect(error.code).toBe(MEDIA_PROCESS_ERROR_CODES.cancelled);
    expect(calls[0]?.child.stdinText).toBe("q");
    expect(existsSync(spec.workDirectory)).toBe(false);
    expect(existsSync(spec.outputPath)).toBe(false);
  });

  it("rejects outputs and work directories outside their roots before spawning", async () => {
    const adapters = await media(succeed());

    const renderOutput = await failureOf(
      runMediaJob(job(PROXY, { outputPath: join(ws.renderOutputRoot, "x.mp4") }), {
        media: adapters,
      }),
    );
    const snapshotWork = await failureOf(
      runMediaJob(job(PROXY, { workDirectory: join(ws.snapshotRoot, "work") }), {
        media: adapters,
      }),
    );
    const audioInProxyRoot = await failureOf(
      runMediaJob(
        job(
          { operation: "audio_extraction", sampleRate: 16_000, channels: 1 },
          { outputPath: join(ws.proxyRoot, "x.wav") },
        ),
        { media: adapters },
      ),
    );
    const outsideInput = await failureOf(
      runMediaJob(job(PROXY, { inputPath: join(ws.outsideRoot, "private.mp4") }), {
        media: adapters,
      }),
    );

    for (const error of [renderOutput, snapshotWork, audioInProxyRoot, outsideInput]) {
      expect(error.code).toBe(MEDIA_PROCESS_ERROR_CODES.pathRejected);
      expect(error.message).not.toContain(ws.workspace);
    }
    expect(calls).toHaveLength(0);
    expect(await readdir(ws.snapshotRoot)).toEqual([]);
  });

  it("fails with MEDIA_BINARY_MISSING or MEDIA_OUTPUT_EMPTY without leaving files", async () => {
    const missing = createMediaProcessAdapters({ environment: { PATH: ws.outsideRoot } });
    const binary = await failureOf(runMediaJob(job(PROXY), { media: missing }));
    expect(binary.code).toBe(MEDIA_PROCESS_ERROR_CODES.binaryMissing);
    expect(binary.message).toMatch(/ffmpeg/);

    const empty = await failureOf(runMediaJob(job(PROXY), { media: await media(succeed("")) }));
    expect(empty.code).toBe(MEDIA_WORKER_ERROR_CODES.outputEmpty);
    expect(await readdir(ws.proxyRoot)).toEqual([]);
    expect(await readdir(join(ws.temporaryRoot, "media-jobs"))).toEqual([]);
  });
});
