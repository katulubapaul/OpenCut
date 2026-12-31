import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMediaProcessAdapters, type MediaProcessConfig } from "./adapters.js";
import { MEDIA_PROCESS_ERROR_CODES, type MediaProcessError } from "./errors.js";
import {
  createFakeSpawn,
  createMissingBinarySpawn,
  type FakeProcessScript,
} from "./testing/fake-spawn.js";
import { createTestWorkspace, type TestWorkspace } from "./testing/workspace.js";

const SECRET = "sk-test-credential-987654";

const FFPROBE_JSON = JSON.stringify({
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
  format: { format_name: "wav", duration: "0.250000", size: "4044" },
});

let ws: TestWorkspace;
let input: string;
let ffmpegPath: string;
let ffprobePath: string;

beforeEach(async () => {
  ws = await createTestWorkspace();
  input = join(ws.mediaRoot, "lecture; rm -rf $(whoami) & 'quoted'.wav");
  await writeFile(input, "RIFF fake bytes");
  ffmpegPath = await ws.writeFakeExecutable("ffmpeg");
  ffprobePath = await ws.writeFakeExecutable("ffprobe");
});

afterEach(async () => {
  await ws.cleanup();
});

function adapters(script: FakeProcessScript, overrides: Partial<MediaProcessConfig> = {}) {
  const fake = createFakeSpawn(script);
  const media = createMediaProcessAdapters({
    ffmpegPath,
    ffprobePath,
    environment: {
      PATH: ws.binRoot,
      SYSTEMROOT: "C:\\Windows",
      TMPDIR: ws.temporaryRoot,
      OPENAI_API_KEY: SECRET,
    },
    spawn: fake.spawn,
    ...overrides,
  });
  return { media, calls: fake.calls };
}

function errorOf(promise: Promise<unknown>): Promise<MediaProcessError> {
  return promise.then(
    () => {
      throw new Error("Expected the media process to fail.");
    },
    (error: unknown) => error as MediaProcessError,
  );
}

describe("probe", () => {
  it("spawns ffprobe without a shell, with an argument array and an allowlisted environment", async () => {
    const { media, calls } = adapters((child) => {
      child.stdout.write(FFPROBE_JSON);
      void child.exit(0);
    });

    const probe = await media.probe({ policy: ws.policy, inputPath: input });

    expect(probe).toMatchObject({ format: "wav", durationUs: 250_000, sizeBytes: 4044 });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.command).toBe(ffprobePath);
    expect(call?.options).toMatchObject({ shell: false, windowsHide: true });
    expect(call?.args).toEqual([
      "-hide_banner",
      "-loglevel",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      "-protocol_whitelist",
      "file",
      "-i",
      `file:${input}`,
    ]);
    const env = call?.options.env ?? {};
    expect(Object.values(env)).not.toContain(SECRET);
    expect(Object.keys(env).sort()).toEqual(
      (process.platform === "win32"
        ? ["AV_LOG_FORCE_NOCOLOR", "PATH", "SYSTEMROOT"]
        : ["AV_LOG_FORCE_NOCOLOR", "PATH", "TMPDIR"]
      ).sort(),
    );
  });

  it("rejects inputs outside the allowed roots before spawning", async () => {
    const outside = join(ws.outsideRoot, "private.wav");
    await writeFile(outside, "x");
    const { media, calls } = adapters(() => undefined);

    const error = await errorOf(media.probe({ policy: ws.policy, inputPath: outside }));

    expect(error.code).toBe(MEDIA_PROCESS_ERROR_CODES.pathRejected);
    expect(error.message).not.toContain(ws.workspace);
    expect(calls).toHaveLength(0);
  });

  it("maps corrupt-input stderr to MEDIA_UNSUPPORTED_INPUT with redacted diagnostics", async () => {
    const { media } = adapters((child) => {
      child.stderr.write(`file:${input}: Invalid data found when processing input\n`);
      child.stderr.write(`env leak ${SECRET} from C:\\Users\\Someone\\private.txt\n`);
      child.stderr.write(`binary ${ffprobePath}\n`);
      void child.exit(1);
    });

    const error = await errorOf(media.probe({ policy: ws.policy, inputPath: input }));

    expect(error.code).toBe(MEDIA_PROCESS_ERROR_CODES.unsupportedInput);
    const tail = error.diagnostics?.stderrTail ?? "";
    expect(tail).toContain("file:<media>");
    expect(tail).toContain("Invalid data found when processing input");
    expect(tail).not.toContain(ws.workspace);
    expect(tail).not.toContain(SECRET);
    expect(tail).not.toContain("Someone");
    expect(tail).not.toContain(ffprobePath);
    expect(JSON.stringify(error.toStructuredError())).not.toContain(ws.workspace);
  });

  it("reports other non-zero exits as MEDIA_PROCESS_FAILED with the exit code", async () => {
    const { media } = adapters((child) => {
      child.stderr.write("Something unexpected happened\n");
      void child.exit(3);
    });

    const error = await errorOf(media.probe({ policy: ws.policy, inputPath: input }));

    expect(error.code).toBe(MEDIA_PROCESS_ERROR_CODES.nonZeroExit);
    expect(error.diagnostics).toMatchObject({ tool: "ffprobe", exitCode: 3, signal: null });
  });

  it("stops the process when stdout exceeds its limit", async () => {
    const { media, calls } = adapters((child) => {
      child.stdout.write("x".repeat(200));
    });

    const error = await errorOf(
      media.probe({ policy: ws.policy, inputPath: input, limits: { maxStdoutBytes: 64 } }),
    );

    expect(error.code).toBe(MEDIA_PROCESS_ERROR_CODES.outputLimitExceeded);
    expect(calls[0]?.child.killSignals).toEqual(["SIGTERM"]);
  });

  it("keeps only the bounded tail of stderr", async () => {
    const { media } = adapters((child) => {
      child.stderr.write(`${"early noise\n".repeat(500)}final line\n`);
      void child.exit(9);
    });

    const error = await errorOf(
      media.probe({ policy: ws.policy, inputPath: input, limits: { maxStderrBytes: 128 } }),
    );

    expect(error.diagnostics?.stderrTruncated).toBe(true);
    expect(error.diagnostics?.stderrTail.endsWith("final line")).toBe(true);
    expect(error.diagnostics?.stderrTail.length).toBeLessThanOrEqual(128);
  });

  it("reports MEDIA_BINARY_MISSING when the executable is not configured or fails to start", async () => {
    const unconfigured = createMediaProcessAdapters({
      environment: { PATH: ws.outsideRoot },
      spawn: createFakeSpawn(() => undefined).spawn,
    });
    const missingOnPath = await errorOf(
      unconfigured.probe({ policy: ws.policy, inputPath: input }),
    );
    expect(missingOnPath.code).toBe(MEDIA_PROCESS_ERROR_CODES.binaryMissing);

    const vanished = createMediaProcessAdapters({
      ffprobePath,
      environment: {},
      spawn: createMissingBinarySpawn(),
    });
    const spawnFailure = await errorOf(vanished.probe({ policy: ws.policy, inputPath: input }));
    expect(spawnFailure.code).toBe(MEDIA_PROCESS_ERROR_CODES.binaryMissing);
  });
});

describe("ffmpeg", () => {
  it("builds bounded file: arguments for inputs and outputs and never overwrites by default", async () => {
    const output = join(ws.proxyRoot, "a proxy.mp4");
    const { media, calls } = adapters((child) => void child.exit(0));

    const result = await media.ffmpeg({
      policy: ws.policy,
      inputs: [{ path: input, options: ["-ss", "1.5"] }],
      outputs: [{ path: output, options: ["-vf", "scale=640:-2", "-c:v", "libx264"] }],
    });

    expect(result.outputPaths).toEqual([output]);
    expect(calls[0]?.command).toBe(ffmpegPath);
    expect(calls[0]?.options).toMatchObject({ shell: false });
    expect(calls[0]?.args).toEqual([
      "-hide_banner",
      "-nostats",
      "-loglevel",
      "error",
      "-n",
      "-ss",
      "1.5",
      "-protocol_whitelist",
      "file",
      "-i",
      `file:${input}`,
      "-vf",
      "scale=640:-2",
      "-c:v",
      "libx264",
      `file:${output}`,
    ]);
  });

  it("runs a filter graph that makes its own frames without an input file, and nothing else", async () => {
    const { media, calls } = adapters((child) => {
      void child.exit(0);
    });
    const output = join(ws.proxyRoot, "titles.mp4");
    await media.ffmpeg({
      policy: ws.policy,
      inputs: [],
      globalOptions: ["-filter_complex", "color=c=black:s=320x180:d=1[v]"],
      outputs: [{ path: output, options: ["-map", "[v]"] }],
    });
    expect(calls[0]?.args.slice(-5)).toEqual([
      "-filter_complex",
      "color=c=black:s=320x180:d=1[v]",
      "-map",
      "[v]",
      `file:${output}`,
    ]);
    const noInput = await errorOf(
      media.ffmpeg({ policy: ws.policy, inputs: [], outputs: [{ path: output }] }),
    );
    expect(noInput.code).toBe(MEDIA_PROCESS_ERROR_CODES.invalidArgument);
    expect(calls).toHaveLength(1);
  });

  it("rejects outputs outside the output roots and unchecked file options before spawning", async () => {
    const { media, calls } = adapters(() => undefined);

    const outsideOutput = await errorOf(
      media.ffmpeg({
        policy: ws.policy,
        inputs: [{ path: input }],
        outputs: [{ path: join(ws.snapshotRoot, "x.mp4") }],
      }),
    );
    expect(outsideOutput.code).toBe(MEDIA_PROCESS_ERROR_CODES.pathRejected);

    for (const options of [
      ["-i", input],
      ["-filter_complex_script", "x.txt"],
      ["-/vf", "x"],
    ]) {
      const forbidden = await errorOf(
        media.ffmpeg({
          policy: ws.policy,
          inputs: [{ path: input }],
          outputs: [{ path: join(ws.proxyRoot, "x.mp4"), options }],
        }),
      );
      expect(forbidden.code).toBe(MEDIA_PROCESS_ERROR_CODES.invalidArgument);
    }
    expect(calls).toHaveLength(0);
  });

  it("asks ffmpeg to quit on cancellation and reports MEDIA_PROCESS_CANCELLED", async () => {
    const controller = new AbortController();
    const { media, calls } = adapters((child) => {
      child.stdin?.on("finish", () => void child.exit(255));
      controller.abort();
    });

    const error = await errorOf(
      media.ffmpeg({
        policy: ws.policy,
        inputs: [{ path: input }],
        outputs: [{ path: join(ws.renderOutputRoot, "out.mp4") }],
        signal: controller.signal,
      }),
    );

    expect(error.code).toBe(MEDIA_PROCESS_ERROR_CODES.cancelled);
    expect(calls[0]?.child.stdinText).toBe("q");
    expect(calls[0]?.child.killSignals).toEqual([]);
  });

  it("kills ffmpeg after the grace period when it ignores the quit request", async () => {
    const controller = new AbortController();
    const { media, calls } = adapters(() => controller.abort());

    const error = await errorOf(
      media.ffmpeg({
        policy: ws.policy,
        inputs: [{ path: input }],
        outputs: [{ path: join(ws.renderOutputRoot, "out.mp4") }],
        signal: controller.signal,
        limits: { gracefulStopTimeoutMs: 20 },
      }),
    );

    expect(error.code).toBe(MEDIA_PROCESS_ERROR_CODES.cancelled);
    expect(calls[0]?.child.stdinText).toBe("q");
    expect(calls[0]?.child.killSignals).toEqual(["SIGKILL"]);
  });

  it("does not spawn when the signal is already aborted", async () => {
    const { media, calls } = adapters(() => undefined);
    const error = await errorOf(
      media.ffmpeg({
        policy: ws.policy,
        inputs: [{ path: input }],
        outputs: [{ path: join(ws.temporaryRoot, "out.wav") }],
        signal: AbortSignal.abort(),
      }),
    );
    expect(error.code).toBe(MEDIA_PROCESS_ERROR_CODES.cancelled);
    expect(calls).toHaveLength(0);
  });

  it("enforces the timeout with a graceful stop followed by a kill", async () => {
    const { media, calls } = adapters(() => undefined);

    const error = await errorOf(
      media.ffmpeg({
        policy: ws.policy,
        inputs: [{ path: input }],
        outputs: [{ path: join(ws.temporaryRoot, "out.wav") }],
        limits: { timeoutMs: 20, gracefulStopTimeoutMs: 20 },
      }),
    );

    expect(error.code).toBe(MEDIA_PROCESS_ERROR_CODES.timeout);
    expect(calls[0]?.child.killSignals).toEqual(["SIGKILL"]);
  });
});
