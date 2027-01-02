import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { MEDIA_PROCESS_ERROR_CODES } from "@opencut/media-process";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MEDIA_WORKER_ERROR_CODES } from "./errors.js";
import { createForkedMediaWorkerLauncher } from "./forked-launcher.js";
import { MediaWorkerJobSchema, type MediaWorkerJob, type MediaWorkerProgress } from "./protocol.js";

/*
 * These tests fork real Node.js processes. Scripted workers exercise the host side of
 * the protocol; the last test runs the compiled worker entry (dist/worker-main.js).
 */

let workspace: string;

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-media-worker-")));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function jobSpec(): MediaWorkerJob {
  const projectRoot = join(workspace, "projects", "project_1");
  return MediaWorkerJobSchema.parse({
    protocolVersion: 1,
    jobId: "job-1",
    projectId: "project_1",
    assetId: "asset-1",
    inputPath: join(workspace, "media", "lesson.mp4"),
    outputPath: join(projectRoot, "proxies", "asset-1-job-1.mp4"),
    workDirectory: join(projectRoot, "temporary", "media-jobs", "job-1-1"),
    directories: {
      projectRoot,
      temporaryRoot: join(projectRoot, "temporary"),
      proxyRoot: join(projectRoot, "proxies"),
      renderOutputRoot: join(projectRoot, "renders"),
    },
    mediaRoots: [join(workspace, "media")],
    sourceDurationUs: 2_000_000,
    settings: {
      operation: "proxy",
      width: 640,
      height: 360,
      maxFrameRate: null,
      includeAudio: false,
    },
    timeoutMs: 60_000,
  });
}

/** Writes an ESM worker script that receives the run message as `message`. */
async function script(body: string): Promise<string> {
  const path = join(workspace, `worker-${String(Math.random()).slice(2)}.mjs`);
  await writeFile(
    path,
    `process.on("message", (message) => {\n  if (message.type !== "run") return;\n${body}\n});\n`,
  );
  return path;
}

describe("createForkedMediaWorkerLauncher", () => {
  it("relays validated progress and the completed result", async () => {
    const entryPath = await script(`
  process.send({ type: "progress", jobId: message.job.jobId,
         progress: { percent: 40, processedDurationUs: 800000, phase: "transcoding" } });
  process.send({ type: "completed", jobId: message.job.jobId, output: {
    uri: "file:///x.mp4", mimeType: "video/mp4", sizeBytes: 3,
    width: 640, height: 360, durationUs: 2000000 } }, () => process.disconnect());`);
    const progress: MediaWorkerProgress[] = [];

    const run = createForkedMediaWorkerLauncher({ entryPath }).launch(jobSpec(), (update) =>
      progress.push(update),
    );

    await expect(run.outcome).resolves.toMatchObject({
      status: "completed",
      output: { sizeBytes: 3 },
    });
    expect(progress).toEqual([{ percent: 40, processedDurationUs: 800_000, phase: "transcoding" }]);
  });

  it("reports a worker that exits without a result as crashed", async () => {
    const entryPath = await script(
      '  process.stderr.write("out of memory\\n");\n  process.exit(3);',
    );

    const outcome = await createForkedMediaWorkerLauncher({ entryPath }).launch(
      jobSpec(),
      () => undefined,
    ).outcome;

    expect(outcome).toEqual({
      status: "failed",
      error: {
        code: MEDIA_WORKER_ERROR_CODES.crashed,
        message: expect.any(String) as string,
        details: { exitCode: 3, signal: null, stderr: "out of memory" },
      },
    });
  });

  it("stops a worker that sends a message outside the protocol", async () => {
    const entryPath = await script(
      '  process.send({ type: "completed", jobId: "another-job", output: {} });\n  setInterval(() => {}, 1000);',
    );

    const outcome = await createForkedMediaWorkerLauncher({ entryPath }).launch(
      jobSpec(),
      () => undefined,
    ).outcome;

    expect(outcome).toMatchObject({
      status: "failed",
      error: { code: MEDIA_WORKER_ERROR_CODES.protocolError },
    });
  });

  it("kills a worker that ignores cancellation after the grace period", async () => {
    const entryPath = await script(
      '  process.send({ type: "progress", jobId: message.job.jobId, progress: { percent: 1, processedDurationUs: null, phase: "transcoding" } });\n  setInterval(() => {}, 1000);',
    );
    const run = createForkedMediaWorkerLauncher({ entryPath, cancelGraceMs: 100 }).launch(
      jobSpec(),
      () => run.cancel(),
    );

    await expect(run.outcome).resolves.toEqual({ status: "cancelled" });
  });

  it("runs the compiled worker and fails with MEDIA_BINARY_MISSING when FFmpeg is absent", async () => {
    const spec = jobSpec();
    await mkdir(spec.directories.temporaryRoot, { recursive: true });
    await mkdir(join(workspace, "empty-path"), { recursive: true });

    const outcome = await createForkedMediaWorkerLauncher({
      // The test imports the TypeScript source, so point at the compiled entry explicitly.
      entryPath: fileURLToPath(new URL("../dist/worker-main.js", import.meta.url)),
      environment: { PATH: join(workspace, "empty-path"), SYSTEMROOT: process.env.SYSTEMROOT },
    }).launch(spec, () => undefined).outcome;

    expect(outcome).toMatchObject({
      status: "failed",
      error: { code: MEDIA_PROCESS_ERROR_CODES.binaryMissing },
    });
    if (outcome.status === "failed") {
      expect(outcome.error.message).toMatch(/Install FFmpeg|ffmpeg/);
    }
    expect(existsSync(spec.workDirectory)).toBe(false);
  });
});
