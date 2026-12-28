import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMediaProcessAdapters } from "./adapters.js";
import {
  createFfmpegProgressParser,
  parseFfmpegClockTime,
  progressPercent,
  type FfmpegProgress,
} from "./ffmpeg-progress.js";
import { createFakeSpawn } from "./testing/fake-spawn.js";
import { createTestWorkspace, type TestWorkspace } from "./testing/workspace.js";

describe("createFfmpegProgressParser", () => {
  it("emits one update per block, across chunk boundaries and CRLF line endings", () => {
    const updates: FfmpegProgress[] = [];
    const parse = createFfmpegProgressParser((progress) => updates.push(progress));

    parse("frame=10\r\nout_time_us=500000\r\nspeed=2.5x\r\nprog");
    parse("ress=continue\r\nout_time_us=N/A\nout_time=00:01:02.250000\n");
    parse("speed=N/A\nprogress=end\n");

    expect(updates).toEqual([
      { outTimeUs: 500_000, speed: 2.5, done: false },
      { outTimeUs: 62_250_000, speed: null, done: true },
    ]);
  });

  it("reads the misnamed out_time_ms key as microseconds and ignores junk", () => {
    const updates: FfmpegProgress[] = [];
    const parse = createFfmpegProgressParser((progress) => updates.push(progress));

    parse(`garbage line\n=novalue\n${"x".repeat(5_000)}\nout_time_ms=1234\nprogress=continue\n`);
    parse("out_time_us=-5\nprogress=continue\n");

    expect(updates).toEqual([
      { outTimeUs: 1234, speed: null, done: false },
      { outTimeUs: null, speed: null, done: false },
    ]);
  });

  it("parses clock times and maps them to a bounded percentage", () => {
    expect(parseFfmpegClockTime("01:00:00.5")).toBe(3_600_500_000);
    expect(parseFfmpegClockTime("00:61:00")).toBeNull();
    expect(progressPercent(250_000, 1_000_000)).toBe(25);
    expect(progressPercent(2_000_000, 1_000_000)).toBe(100);
    expect(progressPercent(null, 1_000_000)).toBeNull();
    expect(progressPercent(10, 0)).toBeNull();
  });
});

describe("ffmpeg progress reporting", () => {
  let ws: TestWorkspace;
  let input: string;

  beforeEach(async () => {
    ws = await createTestWorkspace();
    input = join(ws.mediaRoot, "lesson.mp4");
    await writeFile(input, "fake bytes");
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("adds -progress pipe:1 itself and streams stdout without the stdout byte limit", async () => {
    const block = "out_time_us=100000\nprogress=continue\n";
    const fake = createFakeSpawn((child) => {
      child.stdout.write(block.repeat(50));
      child.stdout.write("out_time_us=2000000\nprogress=end\n");
      void child.exit(0);
    });
    const media = createMediaProcessAdapters({
      ffmpegPath: await ws.writeFakeExecutable("ffmpeg"),
      environment: { PATH: ws.binRoot },
      spawn: fake.spawn,
    });
    const updates: FfmpegProgress[] = [];

    await media.ffmpeg({
      policy: ws.policy,
      inputs: [{ path: input }],
      outputs: [{ path: join(ws.proxyRoot, "proxy.mp4") }],
      onProgress: (progress) => updates.push(progress),
      limits: { maxStdoutBytes: 64 },
    });

    expect(fake.calls[0]?.args.slice(0, 7)).toEqual([
      "-hide_banner",
      "-nostats",
      "-loglevel",
      "error",
      "-n",
      "-progress",
      "pipe:1",
    ]);
    expect(updates).toHaveLength(51);
    expect(updates.at(-1)).toEqual({ outTimeUs: 2_000_000, speed: null, done: true });
  });
});
