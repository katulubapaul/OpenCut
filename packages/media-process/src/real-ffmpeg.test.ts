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
