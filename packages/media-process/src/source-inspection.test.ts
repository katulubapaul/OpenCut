import { createHash } from "node:crypto";
import { appendFile, readFile, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMediaProcessAdapters } from "./adapters.js";
import { MEDIA_PROCESS_ERROR_CODES, type MediaProcessError } from "./errors.js";
import { fingerprintFile, inspectSourceMedia, sourceDisplayName } from "./source-inspection.js";
import { createFakeSpawn, type FakeProcessScript } from "./testing/fake-spawn.js";
import { createTestWorkspace, type TestWorkspace } from "./testing/workspace.js";

const WAV_PROBE_JSON = JSON.stringify({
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
});

let ws: TestWorkspace;
let ffprobePath: string;

beforeEach(async () => {
  ws = await createTestWorkspace();
  ffprobePath = await ws.writeFakeExecutable("ffprobe");
});

afterEach(async () => {
  await ws.cleanup();
});

function media(script: FakeProcessScript) {
  const fake = createFakeSpawn(script);
  return {
    media: createMediaProcessAdapters({
      ffprobePath,
      environment: { PATH: ws.binRoot },
      spawn: fake.spawn,
    }),
    calls: fake.calls,
  };
}

async function writeFixture(name: string, bytes: Uint8Array): Promise<string> {
  const path = join(ws.mediaRoot, name);
  await writeFile(path, bytes);
  // A fixed past mtime makes any write by the import visible.
  await utimes(path, new Date("2024-01-01T00:00:00Z"), new Date("2024-01-01T00:00:00Z"));
  return path;
}

function errorOf(promise: Promise<unknown>): Promise<MediaProcessError> {
  return promise.then(
    () => {
      throw new Error("Expected inspection to fail.");
    },
    (error: unknown) => error as MediaProcessError,
  );
}

describe("fingerprintFile", () => {
  it("returns the SHA-256 of the bytes and leaves the file unchanged", async () => {
    const fixture = MEDIA_FIXTURES.spokenAudio;
    const path = await writeFixture(fixture.name, fixture.bytes);
    const before = await stat(path);

    const fingerprint = await fingerprintFile(path);

    expect(fingerprint).toBe(`sha256:${createHash("sha256").update(fixture.bytes).digest("hex")}`);
    expect(new Uint8Array(await readFile(path))).toEqual(fixture.bytes);
    expect((await stat(path)).mtimeMs).toBe(before.mtimeMs);
  });

  it("reports a missing file with a stable code", async () => {
    const error = await errorOf(fingerprintFile(join(ws.mediaRoot, "gone.wav")));
    expect(error.code).toBe(MEDIA_PROCESS_ERROR_CODES.inputMissing);
  });
});

describe("sourceDisplayName", () => {
  it("returns only the file name for paths, file URIs, and malformed input", () => {
    expect(sourceDisplayName(join(ws.mediaRoot, "lesson one.mp4"))).toBe("lesson one.mp4");
    expect(sourceDisplayName(pathToFileURL(join(ws.mediaRoot, "intro clip.wav")).href)).toBe(
      "intro clip.wav",
    );
    expect(sourceDisplayName("relative/dir/notes.mov")).toBe("notes.mov");
    expect(sourceDisplayName("https://example.com/a/b%20c.mp4")).toBe("b c.mp4");
    expect(sourceDisplayName("bad\u0000name\n.wav")).toBe("badname.wav");
    expect(sourceDisplayName("C:\\")).toBe("(unnamed file)");
  });
});

describe("inspectSourceMedia", () => {
  it("fingerprints, probes, and classifies a supported file without modifying it", async () => {
    const fixture = MEDIA_FIXTURES.spokenAudio;
    const path = await writeFixture(fixture.name, fixture.bytes);
    const before = await stat(path);
    const { media: adapters, calls } = media((child) => {
      child.stdout.write(WAV_PROBE_JSON);
      void child.exit(0);
    });

    const inspected = await inspectSourceMedia({
      media: adapters,
      policy: ws.policy,
      pathOrUri: pathToFileURL(path).href,
    });

    expect(inspected).toMatchObject({
      canonicalPath: path,
      sourceUri: pathToFileURL(path).href,
      displayName: fixture.name,
      kind: "audio",
      probe: { format: "wav", durationUs: 250_000, sizeBytes: fixture.bytes.byteLength },
    });
    expect(inspected.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(calls).toHaveLength(1);
    expect(new Uint8Array(await readFile(path))).toEqual(fixture.bytes);
    expect((await stat(path)).mtimeMs).toBe(before.mtimeMs);
  });

  it("rejects paths outside the policy roots before spawning ffprobe", async () => {
    const outside = join(ws.outsideRoot, "secret.wav");
    await writeFile(outside, MEDIA_FIXTURES.spokenAudio.bytes);
    const { media: adapters, calls } = media((child) => void child.exit(0));

    const error = await errorOf(
      inspectSourceMedia({ media: adapters, policy: ws.policy, pathOrUri: outside }),
    );

    expect(error.code).toBe(MEDIA_PROCESS_ERROR_CODES.pathRejected);
    expect(error.message).not.toContain(ws.outsideRoot);
    expect(calls).toHaveLength(0);
  });

  it("reports a file that changes while it is being probed", async () => {
    const path = await writeFixture("recording.wav", MEDIA_FIXTURES.spokenAudio.bytes);
    const { media: adapters } = media((child) => {
      void appendFile(path, "more samples").then(() => {
        child.stdout.write(WAV_PROBE_JSON);
        void child.exit(0);
      });
    });

    const error = await errorOf(
      inspectSourceMedia({ media: adapters, policy: ws.policy, pathOrUri: path }),
    );

    expect(error.code).toBe(MEDIA_PROCESS_ERROR_CODES.sourceChanged);
  });

  it("passes through FFprobe's unsupported-input classification for corrupt files", async () => {
    const fixture = MEDIA_FIXTURES.corruptVideo;
    const path = await writeFixture(fixture.name, fixture.bytes);
    const { media: adapters } = media((child) => {
      child.stderr.write(`${path}: Invalid data found when processing input\n`);
      void child.exit(1);
    });

    const error = await errorOf(
      inspectSourceMedia({ media: adapters, policy: ws.policy, pathOrUri: path }),
    );

    expect(error.code).toBe(MEDIA_PROCESS_ERROR_CODES.unsupportedInput);
    expect(JSON.stringify(error.toStructuredError())).not.toContain(ws.mediaRoot);
  });
});
