import { execFile, spawn } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { promisify } from "node:util";

import { CONTRACT_SCHEMA_VERSION, ImportAssetsResponseV1Schema } from "@opencut/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LocalServiceHandle } from "../server.js";
import { startProjectService } from "../projects/project-api.js";
import { RecordingService } from "./recording-service.js";

const run = promisify(execFile);
const ffmpeg = await run("ffmpeg", ["-hide_banner", "-version"]).then(
  () => true,
  () => false,
);

/**
 * Two seconds of a tone as WebM/Opus written to a pipe, as a browser's MediaRecorder
 * writes it: the file does not say how long it is.
 */
async function browserLikeRecording(seconds = 2): Promise<Buffer> {
  const child = spawn("ffmpeg", [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    `sine=f=330:d=${String(seconds)}:sample_rate=48000`,
    "-c:a",
    "libopus",
    "-f",
    "webm",
    "pipe:1",
  ]);
  const chunks: Buffer[] = [];
  for await (const chunk of child.stdout) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** A screen recording as a browser writes it: VP9 and Opus in WebM, without its length. */
async function browserLikeScreenRecording(seconds = 2, sound = true): Promise<Buffer> {
  const child = spawn("ffmpeg", [
    ...["-hide_banner", "-loglevel", "error"],
    ...["-f", "lavfi", "-i", `testsrc2=s=640x360:r=30:d=${String(seconds)}`],
    ...(sound ? ["-f", "lavfi", "-i", `sine=f=330:d=${String(seconds)}:sample_rate=48000`] : []),
    ...["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8"],
    ...(sound ? ["-c:a", "libopus"] : []),
    ...["-f", "webm", "pipe:1"],
  ]);
  const chunks: Buffer[] = [];
  for await (const chunk of child.stdout) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

let dataRoot: string;
let service: LocalServiceHandle;

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), "opencut-recordings-"));
  ({ handle: service } = await startProjectService({ dataRoot }));
});

afterEach(async () => {
  await service.close();
  await rm(dataRoot, { recursive: true, force: true });
});

const auth = () => ({ Authorization: `Bearer ${service.sessionToken}` });

async function createProject(): Promise<string> {
  const response = await fetch(`${service.origin}/api/projects`, {
    method: "POST",
    headers: { ...auth(), "Content-Type": "application/json", "Idempotency-Key": "create-1" },
    body: JSON.stringify({
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      name: "Lesson",
      autosaveInactivityMs: 2_000,
    }),
  });
  const body = (await response.json()) as { snapshot: { projectId: string } };
  return body.snapshot.projectId;
}

function upload(
  projectId: string,
  body: Buffer,
  type = "audio/webm;codecs=opus",
  kind: string | null = null,
) {
  const query = kind === null ? "" : `?kind=${kind}`;
  return fetch(`${service.origin}/api/projects/${projectId}/recordings${query}`, {
    method: "POST",
    headers: { ...auth(), "Content-Type": type },
    body: new Uint8Array(body),
  });
}

describe.skipIf(!ffmpeg)("voice-over recordings", () => {
  it("saves a browser recording with its length and imports it as audio", async () => {
    const projectId = await createProject();
    const response = await upload(projectId, await browserLikeRecording(2));
    expect(response.status).toBe(201);
    const result = ImportAssetsResponseV1Schema.parse(await response.json());
    const asset = result.accepted[0]?.asset;
    expect(asset?.kind).toBe("audio");
    expect(Math.abs((asset?.probe.durationUs ?? 0) - 2_000_000)).toBeLessThan(100_000);
    expect(result.accepted[0]?.displayName).toMatch(
      /^Voice-over \d{4}-\d\d-\d\d \d\d\.\d\d\.\d\d \w{4}\.webm$/,
    );

    const project = await fetch(`${service.origin}/api/projects/${projectId}`, { headers: auth() });
    const { snapshot } = (await project.json()) as {
      snapshot: { assets: Record<string, unknown> };
    };
    expect(Object.keys(snapshot.assets)).toEqual([asset?.id]);

    // Kept in the project's recordings folder; nothing is left in its temporary folder.
    const projectRoot = join(dataRoot, "projects", projectId);
    expect(await readdir(join(projectRoot, "recordings"))).toHaveLength(1);
    expect(await readdir(join(projectRoot, "temporary"))).toEqual([]);

    // The permanent-delete warning counts it.
    await fetch(`${service.origin}/api/projects/${projectId}/trash`, {
      method: "POST",
      headers: auth(),
    });
    const trash = (await (
      await fetch(`${service.origin}/api/trash`, { headers: auth() })
    ).json()) as {
      projects: { recordingCount: number }[];
    };
    expect(trash.projects[0]?.recordingCount).toBe(1);
  }, 60_000);

  it("refuses other formats, unknown projects, and unreadable sound, leaving nothing behind", async () => {
    const projectId = await createProject();
    expect((await upload(projectId, Buffer.from("x"), "video/mp4")).status).toBe(415);
    expect((await upload("no-such-project", await browserLikeRecording(1))).status).toBe(404);

    const garbage = await upload(projectId, Buffer.from("this is not sound".repeat(100)));
    expect(garbage.status).toBe(422);
    expect(((await garbage.json()) as { error: { code: string } }).error.code).toBe(
      "RECORDING_UNREADABLE",
    );
    const projectRoot = join(dataRoot, "projects", projectId);
    expect(await readdir(join(projectRoot, "temporary"))).toEqual([]);
    expect(await readdir(projectRoot)).not.toContain("recordings");

    // The session token is required.
    const anonymous = await fetch(`${service.origin}/api/projects/${projectId}/recordings`, {
      method: "POST",
      headers: { "Content-Type": "audio/webm" },
      body: new Uint8Array(Buffer.from("x")),
    });
    expect(anonymous.status).toBe(401);
  }, 60_000);
});

describe.skipIf(!ffmpeg)("screen and camera recordings", () => {
  it("saves a screen recording with its picture, sound and length, and a camera one", async () => {
    const projectId = await createProject();
    const screen = await upload(
      projectId,
      await browserLikeScreenRecording(2),
      "video/webm;codecs=vp9,opus",
      "screen",
    );
    expect(screen.status).toBe(201);
    const saved = ImportAssetsResponseV1Schema.parse(await screen.json()).accepted[0];
    expect(saved?.asset.kind).toBe("video");
    expect(saved?.displayName).toMatch(/^Screen recording \d{4}-\d\d-\d\d .*\.webm$/);
    expect(saved?.asset.probe.streams.map((stream) => stream.kind).sort()).toEqual([
      "audio",
      "video",
    ]);
    expect(Math.abs((saved?.asset.probe.durationUs ?? 0) - 2_000_000)).toBeLessThan(150_000);

    // A camera recording made at the same time, without sound.
    const camera = await upload(
      projectId,
      await browserLikeScreenRecording(2, false),
      "video/webm;codecs=vp9",
      "camera",
    );
    expect(camera.status).toBe(201);
    const cameraAsset = ImportAssetsResponseV1Schema.parse(await camera.json()).accepted[0];
    expect(cameraAsset?.displayName).toMatch(/^Camera /);
    expect(cameraAsset?.asset.probe.streams.map((stream) => stream.kind)).toEqual(["video"]);
    expect(await readdir(join(dataRoot, "projects", projectId, "recordings"))).toHaveLength(2);
  }, 60_000);

  it("accepts only video for screen recordings and only known kinds", async () => {
    const projectId = await createProject();
    const sound = await browserLikeRecording(1);
    expect((await upload(projectId, sound, "audio/webm", "screen")).status).toBe(415);
    expect((await upload(projectId, sound, "video/webm", "voice")).status).toBe(415);
    expect((await upload(projectId, sound, "video/webm", "desktop")).status).toBe(400);
    const silent = await upload(projectId, sound, "video/webm", "screen");
    expect(silent.status).toBe(422);
    expect(((await silent.json()) as { error: { message: string } }).error.message).toMatch(
      /no readable picture/,
    );
  }, 60_000);
});

describe("recording size limit", () => {
  it("stops reading an upload that is too long", async () => {
    const recordings = new RecordingService({
      storagePaths: {
        dataRoot,
        databaseFile: join(dataRoot, "db"),
        projectsRoot: join(dataRoot, "projects"),
      },
      projects: { loadProject: () => ({}) } as never,
      media: { ffmpeg: () => Promise.reject(new Error("not reached")) },
      maxBytes: 10,
    });
    await expect(
      recordings.save("project-1", {
        contentType: "audio/webm",
        body: Readable.from([Buffer.alloc(8), Buffer.alloc(8)]),
      }),
    ).rejects.toMatchObject({ status: 413, code: "PAYLOAD_TOO_LARGE" });
    expect(await readdir(join(dataRoot, "projects", "project-1", "temporary"))).toEqual([]);
  });

  it("allows screen recordings a larger size than voice-overs", async () => {
    const recordings = new RecordingService({
      storagePaths: {
        dataRoot,
        databaseFile: join(dataRoot, "db"),
        projectsRoot: join(dataRoot, "projects"),
      },
      projects: { loadProject: () => ({}) } as never,
      media: { ffmpeg: () => Promise.reject(new Error("stop here")) },
      maxBytes: 10,
      maxVideoBytes: 100,
    });
    // 16 bytes passes the screen limit and reaches FFmpeg (which fails here on purpose).
    await expect(
      recordings.save("project-1", {
        kind: "screen",
        contentType: "video/webm",
        body: Readable.from([Buffer.alloc(8), Buffer.alloc(8)]),
      }),
    ).rejects.toMatchObject({ status: 422, code: "RECORDING_UNREADABLE" });
  });
});
