import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMediaProcessAdapters } from "./adapters.js";
import { MEDIA_PROCESS_ERROR_CODES } from "./errors.js";
import { resolveMediaExecutable } from "./executables.js";
import { createTestWorkspace, type TestWorkspace } from "./testing/workspace.js";

/** These tests run only when ffmpeg and ffprobe are installed on PATH. */
const binariesAvailable = await Promise.all([
  resolveMediaExecutable("ffmpeg"),
  resolveMediaExecutable("ffprobe"),
]).then(
  () => true,
  () => false,
);

describe.skipIf(!binariesAvailable)("real FFmpeg and FFprobe binaries", () => {
  let ws: TestWorkspace;

  beforeEach(async () => {
    ws = await createTestWorkspace();
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("probes the deterministic WAV fixture and leaves its bytes unchanged", async () => {
    const fixture = MEDIA_FIXTURES.spokenAudio;
    const input = join(ws.mediaRoot, fixture.name);
    await writeFile(input, fixture.bytes);

    const probe = await createMediaProcessAdapters().probe({ policy: ws.policy, inputPath: input });

    expect(probe).toMatchObject({
      format: "wav",
      durationUs: fixture.expectedProbe.durationUs,
      sizeBytes: fixture.bytes.byteLength,
    });
    expect(probe.streams).toEqual([
      expect.objectContaining({
        kind: "audio",
        codec: "pcm_s16le",
        sampleRate: 8_000,
        channels: 1,
      }),
    ]);
    expect(new Uint8Array(await readFile(input))).toEqual(fixture.bytes);
  });

  it("rejects the corrupt fixture as unsupported input", async () => {
    const fixture = MEDIA_FIXTURES.corruptVideo;
    const input = join(ws.mediaRoot, fixture.name);
    await writeFile(input, fixture.bytes);

    await expect(
      createMediaProcessAdapters().probe({ policy: ws.policy, inputPath: input }),
    ).rejects.toMatchObject({ code: MEDIA_PROCESS_ERROR_CODES.unsupportedInput });
  });

  it("encodes raw RGBA frames piped on standard input, losslessly", async () => {
    const output = join(ws.temporaryRoot, "frames.mkv");
    const media = createMediaProcessAdapters();
    const frame = (value: number) => new Uint8Array(4 * 4 * 4).fill(value);
    let written = 0;
    async function* frames() {
      for (const value of [10, 120, 250]) {
        written += 1;
        yield frame(value);
      }
    }
    await media.ffmpeg({
      policy: ws.policy,
      rawVideoInput: { width: 4, height: 4, fps: 30, frames: frames() },
      inputs: [],
      outputs: [{ path: output, options: ["-c:v", "ffv1", "-pix_fmt", "bgra"] }],
    });
    expect(written).toBe(3);
    const probe = await media.probe({ policy: ws.policy, inputPath: output });
    expect(probe.streams[0]).toMatchObject({ kind: "video", codec: "ffv1", width: 4, height: 4 });
  });

  it("fails with the frame source's error and stops FFmpeg", async () => {
    const media = createMediaProcessAdapters();
    async function* frames() {
      yield new Uint8Array(4 * 4 * 4);
      throw new Error("drawing failed");
    }
    await expect(
      media.ffmpeg({
        policy: ws.policy,
        rawVideoInput: { width: 4, height: 4, fps: 30, frames: frames() },
        inputs: [],
        outputs: [{ path: join(ws.temporaryRoot, "broken.mkv"), options: ["-c:v", "ffv1"] }],
      }),
    ).rejects.toThrow("drawing failed");
  });

  it("transcodes the fixture into the temporary root and probes the output", async () => {
    const fixture = MEDIA_FIXTURES.spokenAudio;
    const input = join(ws.mediaRoot, fixture.name);
    const output = join(ws.temporaryRoot, "extracted audio.wav");
    await writeFile(input, fixture.bytes);
    const media = createMediaProcessAdapters();

    await media.ffmpeg({
      policy: ws.policy,
      inputs: [{ path: input }],
      outputs: [{ path: output, options: ["-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le"] }],
    });

    const probe = await media.probe({ policy: ws.policy, inputPath: output });
    expect(probe.streams[0]).toMatchObject({ kind: "audio", sampleRate: 16_000, channels: 1 });
  });
});
