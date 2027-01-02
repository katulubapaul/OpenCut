/*
 * Render Jobs through the local service (Requirements 8.2–8.6): pinned revisions, the
 * persistent queue, progress events, cancellation, failures, restart, and a real export
 * through the compiled Render Worker and FFmpeg.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  CONTRACT_SCHEMA_VERSION,
  RenderJobResponseV1Schema,
  type ProjectSnapshotV1,
  type RenderJobV1,
} from "@opencut/contracts";
import { resolveMediaExecutable } from "@opencut/media-process";
import {
  createForkedRenderWorkerLauncher,
  RENDER_ERROR_CODES,
  renderError,
  type RenderWorkerJob,
  type RenderWorkerLauncher,
  type RenderWorkerOutcome,
  type RenderWorkerProgress,
} from "@opencut/render-worker";
import { FakeClock } from "@opencut/test-fixtures/clock";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import { startProjectService, type ProjectApi } from "../projects/project-api.js";
import type { LocalServiceHandle } from "../server.js";
import { RENDER_SERVICE_ERROR_CODES } from "./render-job-service.js";

const S = 1_000_000;
const ffmpegAvailable = await Promise.all([
  resolveMediaExecutable("ffmpeg"),
  resolveMediaExecutable("ffprobe"),
]).then(
  () => true,
  () => false,
);
const WORKER_ENTRY = fileURLToPath(
  new URL("../../../../workers/render-worker/dist/worker-main.js", import.meta.url),
);

/** A launcher whose runs finish when the test says so. */
class ScriptedLauncher implements RenderWorkerLauncher {
  public readonly runs: {
    job: RenderWorkerJob;
    progress: (progress: RenderWorkerProgress) => void;
    finish: (outcome: RenderWorkerOutcome) => void;
    cancelled: boolean;
  }[] = [];

  public launch(job: RenderWorkerJob, onProgress: (progress: RenderWorkerProgress) => void) {
    let finish: (outcome: RenderWorkerOutcome) => void = () => undefined;
    const outcome = new Promise<RenderWorkerOutcome>((resolve) => {
      finish = resolve;
    });
    const entry = { job, progress: onProgress, finish, cancelled: false };
    this.runs.push(entry);
    return {
      outcome,
      cancel: () => {
        entry.cancelled = true;
        finish({ status: "cancelled" });
      },
    };
  }
}

let workspace: string;
let mediaRoot: string;
let service: { handle: LocalServiceHandle; api: ProjectApi } | undefined;
let keys = 0;
const key = (prefix: string) => `${prefix}-${String(++keys)}`;

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-renders-")));
  mediaRoot = join(workspace, "media");
  await mkdir(mediaRoot);
});

afterEach(async () => {
  await service?.handle.close();
  service = undefined;
  await rm(workspace, { recursive: true, force: true });
});

async function start(launcher: RenderWorkerLauncher) {
  service = await startProjectService(
    { dataRoot: join(workspace, "data") },
    {
      autosave: { timers: new FakeClock(Date.now()) },
      assetImport: { mediaRoots: [mediaRoot] },
      renders: { launcher },
    },
  );
  return service.api;
}

function apply(
  api: ProjectApi,
  snapshot: ProjectSnapshotV1,
  command: Parameters<ProjectApi["service"]["applyCommand"]>[1]["envelope"]["command"],
) {
  const id = key("cmd");
  return api.service.applyCommand(
    snapshot.projectId,
    {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      envelope: {
        id,
        idempotencyKey: id,
        expectedRevision: snapshot.revision,
        actor: "creator",
        command,
      },
    },
    id,
  ).body.snapshot;
}

/** A project with one title card (no media needed). */
async function titled(api: ProjectApi, text = "Fractions"): Promise<ProjectSnapshotV1> {
  const created = (
    await api.service.createProject(
      { schemaVersion: CONTRACT_SCHEMA_VERSION, name: "Lesson One", autosaveInactivityMs: 600_000 },
      key("create"),
    )
  ).body.snapshot;
  return apply(api, created, {
    type: "add_clip",
    variantId: created.activeVariantId,
    trackId: "track-graphic-1",
    clip: {
      id: "title",
      assetId: null,
      timelineStartUs: 0,
      timelineDurationUs: 2 * S,
      sourceStartUs: 0,
      sourceDurationUs: 2 * S,
      transform: null,
      gain: null,
      generatedContent: {
        type: "text",
        text,
        style: {
          fontFamily: "sans-serif",
          fontSizePx: 64,
          color: "#ffffff",
          backgroundColor: null,
          align: "center",
        },
      },
    },
  });
}

function create(
  api: ProjectApi,
  snapshot: ProjectSnapshotV1,
  overrides: Partial<{
    preset: "youtube" | "tiktok";
    fileName: string | null;
    projectRevision: number;
    idempotencyKey: string;
    stillAtUs: number;
    burnCaptions: boolean;
    range: { startUs: number; endUs: number };
  }> = {},
) {
  return api.renders.create(snapshot.projectId, {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    projectRevision: snapshot.revision,
    variantId: snapshot.activeVariantId,
    preset: "youtube",
    fileName: null,
    idempotencyKey: key("render"),
    ...overrides,
  });
}

function refusal(work: () => unknown): ServiceError {
  try {
    work();
  } catch (error) {
    if (error instanceof ServiceError) return error;
    throw error;
  }
  throw new Error("Expected a ServiceError");
}

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe("Render Jobs", () => {
  it("pins the revision, queues jobs one at a time, and reports progress and completion", async () => {
    const launcher = new ScriptedLauncher();
    const api = await start(launcher);
    const snapshot = await titled(api);
    const first = create(api, snapshot).body.render;
    expect(first).toMatchObject({
      status: "preparing",
      projectRevision: snapshot.revision,
      fileName: `lesson-one-youtube-r${String(snapshot.revision)}.mp4`,
      durationUs: 2 * S,
    });
    const second = create(api, snapshot, { preset: "youtube", fileName: "second" }).body.render;
    expect([second.status, second.fileName]).toEqual(["queued", "second.mp4"]);
    expect(launcher.runs).toHaveLength(1);

    // Later edits do not change the pinned graph.
    const edited = apply(api, snapshot, {
      type: "delete_clip",
      variantId: snapshot.activeVariantId,
      trackId: "track-graphic-1",
      clipId: "title",
    });
    const pinned = launcher.runs[0]!.job.graph;
    expect(pinned.revision).toBe(snapshot.revision);
    expect(pinned.nodes.some((node) => node.type === "text")).toBe(true);

    launcher.runs[0]!.progress({ phase: "rendering", percent: 40, processedDurationUs: S });
    expect(api.renders.get(snapshot.projectId, first.id)).toMatchObject({
      status: "rendering",
      progress: { percent: 40, phase: "rendering", processedDurationUs: S },
    });
    const output = join(workspace, "out.mp4");
    launcher.runs[0]!.finish({
      status: "completed",
      output: { path: output, sizeBytes: 1234, width: 1920, height: 1080, durationUs: 2 * S },
    });
    await until(() => launcher.runs.length === 2);
    expect(api.renders.get(snapshot.projectId, first.id)).toMatchObject({
      status: "completed",
      outputSizeBytes: 1234,
      progress: { percent: 100 },
    });
    // The next job started after the first finished.
    expect(launcher.runs).toHaveLength(2);
    expect(api.renders.get(snapshot.projectId, second.id).status).toBe("preparing");
    // Rendering never changed the Project.
    expect(api.service.loadProject(snapshot.projectId)).toEqual(edited);
  });

  it("cancels queued and running jobs and reports failures without changing the Project", async () => {
    const launcher = new ScriptedLauncher();
    const api = await start(launcher);
    const snapshot = await titled(api);
    const running = create(api, snapshot, { fileName: "a" }).body.render;
    const queued = create(api, snapshot, { fileName: "b" }).body.render;
    const third = create(api, snapshot, { fileName: "c" }).body.render;
    expect(api.renders.cancel(snapshot.projectId, queued.id).status).toBe("cancelled");
    api.renders.cancel(snapshot.projectId, running.id);
    await until(() => api.renders.get(snapshot.projectId, running.id).status === "cancelled");
    await until(() => launcher.runs.length === 2);
    expect(launcher.runs[0]!.cancelled).toBe(true);
    expect(api.renders.get(snapshot.projectId, running.id).status).toBe("cancelled");
    // The cancelled queued job never started; the third did.
    expect(launcher.runs.map((run) => run.job.jobId)).toEqual([running.id, third.id]);
    launcher.runs[1]!.finish({ status: "failed", error: renderError(RENDER_ERROR_CODES.diskFull) });
    await until(() => api.renders.get(snapshot.projectId, third.id).status === "failed");
    expect(api.renders.get(snapshot.projectId, third.id)).toMatchObject({
      status: "failed",
      errorCode: RENDER_ERROR_CODES.diskFull,
      errorMessage:
        "There is not enough disk space to write the video. Free some space, then export again.",
    });
    expect(refusal(() => api.renders.cancel(snapshot.projectId, third.id)).code).toBe(
      RENDER_SERVICE_ERROR_CODES.finished,
    );
    expect(api.service.loadProject(snapshot.projectId)).toEqual(snapshot);
  });

  it("refuses stale revisions, taken names, wrong orientations, and missing media", async () => {
    const api = await start(new ScriptedLauncher());
    const snapshot = await titled(api);
    expect(
      refusal(() => create(api, snapshot, { projectRevision: snapshot.revision - 1 })).code,
    ).toBe(SERVICE_ERROR_CODES.revisionConflict);
    create(api, snapshot, { fileName: "lesson.mp4" });
    expect(refusal(() => create(api, snapshot, { fileName: "lesson" })).code).toBe(
      RENDER_SERVICE_ERROR_CODES.outputExists,
    );
    const wrong = refusal(() => create(api, snapshot, { preset: "tiktok" }));
    expect([wrong.status, wrong.code]).toEqual([422, RENDER_SERVICE_ERROR_CODES.notReady]);
    expect(wrong.details).toEqual({
      issues: [expect.objectContaining({ code: "RENDER_ASPECT_MISMATCH" })],
    });
    // A retried request returns the same job.
    const once = create(api, snapshot, { fileName: "retry", idempotencyKey: "same" });
    const again = create(api, snapshot, { fileName: "retry", idempotencyKey: "same" });
    expect([again.replayed, again.body.render.id]).toEqual([true, once.body.render.id]);
  });

  it("saves one frame as a PNG through the same queue", async () => {
    const launcher = new ScriptedLauncher();
    const api = await start(launcher);
    const snapshot = await titled(api);
    const still = create(api, snapshot, { stillAtUs: 1_500_000 }).body.render;
    expect(still).toMatchObject({
      status: "preparing",
      stillAtUs: 1_500_000,
      fileName: `lesson-one-youtube-r${String(snapshot.revision)}-frame-00m01s500.png`,
      // Only the second around the frame is rendered.
      durationUs: S,
    });
    const encode = launcher.runs[0]!.job.graph.nodes.find((node) => node.type === "encode");
    expect(encode).toMatchObject({
      outputPath: join(
        workspace,
        "data",
        "projects",
        snapshot.projectId,
        "renders",
        still.fileName,
      ),
      still: { atUs: 500_000 },
    });
    // A picture and a video can share a name; the extensions differ.
    create(api, snapshot, { fileName: "lesson" });
    expect(create(api, snapshot, { fileName: "lesson", stillAtUs: 0 }).body.render.fileName).toBe(
      "lesson.png",
    );
    expect(
      refusal(() => create(api, snapshot, { fileName: "lesson.png", stillAtUs: 0 })).code,
    ).toBe(RENDER_SERVICE_ERROR_CODES.outputExists);
    // A video has no still time.
    expect(create(api, snapshot, { fileName: "video" }).body.render).not.toHaveProperty(
      "stillAtUs",
    );
  });

  it("leaves captions out of the picture when asked, and burns them in otherwise", async () => {
    const launcher = new ScriptedLauncher();
    const api = await start(launcher);
    let snapshot = await titled(api);
    snapshot = apply(api, snapshot, {
      type: "set_caption_clips",
      variantId: snapshot.activeVariantId,
      trackId: "track-caption-1",
      clips: [
        {
          id: "cap",
          assetId: null,
          timelineStartUs: 0,
          timelineDurationUs: S,
          sourceStartUs: 0,
          sourceDurationUs: S,
          transform: null,
          gain: null,
          generatedContent: {
            type: "caption",
            text: "Halves",
            style: {
              fontFamily: "sans-serif",
              fontSizePx: 48,
              color: "#ffffff",
              backgroundColor: null,
              align: "center",
            },
          },
        },
      ],
    });
    const captionsIn = (index: number) =>
      launcher.runs[index]!.job.graph.nodes.some(
        (node) => node.type === "text" && node.items.some((item) => item.kind === "caption"),
      );
    const burned = create(api, snapshot, { fileName: "with" }).body.render;
    expect(burned).not.toHaveProperty("burnCaptions");
    expect(captionsIn(0)).toBe(true);
    const plain = create(api, snapshot, { fileName: "without", burnCaptions: false }).body.render;
    expect(plain.burnCaptions).toBe(false);
    launcher.runs[0]!.finish({ status: "cancelled" });
    await until(() => launcher.runs.length === 2);
    expect(captionsIn(1)).toBe(false);
    // The title on its graphics track is still drawn.
    expect(launcher.runs[1]!.job.graph.nodes.some((node) => node.type === "text")).toBe(true);
  });

  it("exports a part of the version as a video of its own, from 0", async () => {
    const launcher = new ScriptedLauncher();
    const api = await start(launcher);
    let snapshot = await titled(api);
    // A second title at 3-6 s, so the version is 6 s long.
    snapshot = apply(api, snapshot, {
      type: "add_clip",
      variantId: snapshot.activeVariantId,
      trackId: "track-graphic-1",
      clip: {
        id: "second",
        assetId: null,
        timelineStartUs: 3 * S,
        timelineDurationUs: 3 * S,
        sourceStartUs: 0,
        sourceDurationUs: 3 * S,
        transform: null,
        gain: null,
        generatedContent: {
          type: "text",
          text: "Halves",
          style: {
            fontFamily: "sans-serif",
            fontSizePx: 64,
            color: "#ffffff",
            backgroundColor: null,
            align: "center",
          },
        },
      },
    });
    const part = create(api, snapshot, {
      fileName: "halves",
      range: { startUs: 4 * S, endUs: 6 * S },
    }).body.render;
    expect(part).toMatchObject({ range: { startUs: 4 * S, endUs: 6 * S }, durationUs: 2 * S });
    const texts = launcher.runs[0]!.job.graph.nodes.flatMap((node) =>
      node.type === "text" ? node.items.map((item) => [item.text, item.startUs, item.endUs]) : [],
    );
    // Only the second title, cut to the part, from 0.
    expect(texts).toEqual([["Halves", 0, 2 * S]]);
    // The project is not changed.
    expect(api.service.loadProject(snapshot.projectId).revision).toBe(snapshot.revision);
    expect(
      refusal(() => create(api, snapshot, { range: { startUs: 6 * S, endUs: 9 * S } })).status,
    ).toBe(422);
    expect(
      refusal(() => create(api, snapshot, { range: { startUs: S, endUs: 1_500_000 } })).status,
    ).toBe(422);
  });

  it("puts interrupted jobs back in the queue after a restart", async () => {
    let launcher = new ScriptedLauncher();
    let api = await start(launcher);
    const snapshot = await titled(api);
    const job = create(api, snapshot).body.render;
    launcher.runs[0]!.progress({ phase: "rendering", percent: 50, processedDurationUs: S });
    await service!.handle.close();
    service = undefined;
    launcher = new ScriptedLauncher();
    api = await start(launcher);
    expect(launcher.runs.map((run) => run.job.jobId)).toEqual([job.id]);
    expect(api.renders.get(snapshot.projectId, job.id)).toMatchObject({
      status: "preparing",
      progress: { percent: 0 },
    });
  });

  it("lists the presets and the destination, and has no file link before completion", async () => {
    const api = await start(new ScriptedLauncher());
    const snapshot = await titled(api);
    const options = api.renders.exportOptions(snapshot.projectId);
    expect(options.presets.map((preset) => preset.summary)).toEqual([
      "Horizontal 16:9, 1920 x 1080, 30 fps, MP4 (H.264 video, AAC audio)",
      "Horizontal 16:9, 3840 x 2160 (4K), 30 fps, MP4 (H.264 video, AAC audio). Takes about four times as long as 1080p.",
      "Vertical 9:16, 1080 x 1920, 30 fps, MP4 (H.264 video, AAC audio)",
      "Square 1:1, 1080 x 1080, 30 fps, MP4 (H.264 video, AAC audio)",
      "Portrait 4:5, 1080 x 1350, 30 fps, MP4 (H.264 video, AAC audio)",
    ]);
    expect(options.destinationFolder).toBe(
      join(workspace, "data", "projects", snapshot.projectId, "renders"),
    );
    const job = create(api, snapshot).body.render;
    const { handle } = service!;
    const response = await fetch(
      `${handle.origin}/api/projects/${snapshot.projectId}/renders/${job.id}/file-url`,
      {
        headers: { Authorization: `Bearer ${handle.sessionToken}` },
      },
    );
    expect(response.status).toBe(409);
  });

  it("serves the render routes", async () => {
    const api = await start(new ScriptedLauncher());
    const snapshot = await titled(api);
    const { handle } = service!;
    const response = await fetch(`${handle.origin}/api/projects/${snapshot.projectId}/renders`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${handle.sessionToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "r-1",
      },
      body: JSON.stringify({
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        projectRevision: snapshot.revision,
        variantId: snapshot.activeVariantId,
        preset: "youtube",
        fileName: "../escape",
        idempotencyKey: "r-1",
      }),
    });
    expect(response.status).toBe(400);
    const ok = await fetch(`${handle.origin}/api/projects/${snapshot.projectId}/renders`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${handle.sessionToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "r-2",
      },
      body: JSON.stringify({
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        projectRevision: snapshot.revision,
        variantId: snapshot.activeVariantId,
        preset: "youtube",
        fileName: null,
        idempotencyKey: "r-2",
      }),
    });
    expect(ok.status).toBe(201);
    const render: RenderJobV1 = RenderJobResponseV1Schema.parse(await ok.json()).render;
    const cancelled = await fetch(
      `${handle.origin}/api/projects/${snapshot.projectId}/renders/${render.id}`,
      {
        method: "DELETE",
        headers: { Authorization: `Bearer ${handle.sessionToken}` },
      },
    );
    expect(cancelled.status).toBe(200);
    await until(() => api.renders.get(snapshot.projectId, render.id).status === "cancelled");
  });
});

describe.skipIf(!ffmpegAvailable || !existsSync(WORKER_ENTRY))(
  "Render Jobs with the real worker",
  () => {
    it("exports a YouTube video with a narration clip through a forked worker", async () => {
      const ffmpeg = await resolveMediaExecutable("ffmpeg");
      const ffprobe = await resolveMediaExecutable("ffprobe");
      const api = await start(
        createForkedRenderWorkerLauncher({
          entryPath: WORKER_ENTRY,
          tools: { ffmpegPath: ffmpeg, ffprobePath: ffprobe },
        }),
      );
      const wav = join(mediaRoot, "voice.wav");
      await promisify(execFile)(ffmpeg, [
        "-nostdin",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=f=330:d=2",
        "-ac",
        "1",
        wav,
      ]);
      let snapshot = await titled(api);
      const imported = await api.service.importAssets(snapshot.projectId, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        sourceUris: [wav],
        idempotencyKey: key("import"),
      });
      const asset = imported.body.accepted[0]!.asset;
      snapshot = api.service.loadProject(snapshot.projectId);
      snapshot = apply(api, snapshot, {
        type: "add_clip",
        variantId: snapshot.activeVariantId,
        trackId: "track-audio-1",
        clip: {
          id: "voice",
          assetId: asset.id,
          timelineStartUs: 0,
          timelineDurationUs: 2 * S,
          sourceStartUs: 0,
          sourceDurationUs: 2 * S,
          transform: null,
          gain: 1,
          generatedContent: null,
        },
      });
      const job = create(api, snapshot, { fileName: "final" }).body.render;
      await api.renders.whenIdle();
      const done = api.renders.get(snapshot.projectId, job.id);
      expect(done).toMatchObject({
        status: "completed",
        fileName: "final.mp4",
        progress: { percent: 100, phase: "completed" },
      });
      expect(done.outputSizeBytes).toBeGreaterThan(0);
      const path = fileURLToPath(done.outputUri!);
      expect(path).toBe(
        join(workspace, "data", "projects", snapshot.projectId, "renders", "final.mp4"),
      );
      const { stdout } = await promisify(execFile)(ffprobe, [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_name,width,height",
        "-of",
        "csv=p=0",
        path,
      ]);
      expect(stdout.trim().split("\n")).toEqual(["h264,1920,1080", "aac"]);
      // A signed link serves the file inline or as a download, without the session token.
      const { handle } = service!;
      const auth = { Authorization: `Bearer ${handle.sessionToken}` };
      const linkFor = async (download: boolean) =>
        (await (
          await fetch(
            `${handle.origin}/api/projects/${snapshot.projectId}/renders/${job.id}/file-url${download ? "?download=1" : ""}`,
            { headers: auth },
          )
        ).json()) as { url: string; fileName: string };
      const inline = await linkFor(false);
      expect(inline.fileName).toBe("final.mp4");
      const partial = await fetch(`${handle.origin}${inline.url}`, {
        headers: { Range: "bytes=0-99" },
      });
      expect([
        partial.status,
        partial.headers.get("content-type"),
        partial.headers.get("content-disposition"),
      ]).toEqual([206, "video/mp4", "inline"]);
      const download = await fetch(`${handle.origin}${(await linkFor(true)).url}`);
      expect(download.headers.get("content-disposition")).toBe(
        `attachment; filename="final.mp4"; filename*=UTF-8''final.mp4`,
      );
      expect((await download.arrayBuffer()).byteLength).toBe(done.outputSizeBytes);
      // Scratch folders are gone.
      const temporary = join(
        workspace,
        "data",
        "projects",
        snapshot.projectId,
        "temporary",
        "renders",
      );
      expect(existsSync(temporary) ? await readdir(temporary) : []).toEqual([]);
    }, 60_000);

    it("saves a frame of a titles-only project as a PNG and serves it as an image", async () => {
      const ffmpeg = await resolveMediaExecutable("ffmpeg");
      const ffprobe = await resolveMediaExecutable("ffprobe");
      const api = await start(
        createForkedRenderWorkerLauncher({
          entryPath: WORKER_ENTRY,
          tools: { ffmpegPath: ffmpeg, ffprobePath: ffprobe },
        }),
      );
      const snapshot = await titled(api);
      const job = create(api, snapshot, { fileName: "cover", stillAtUs: S }).body.render;
      await api.renders.whenIdle();
      const done = api.renders.get(snapshot.projectId, job.id);
      expect([done.errorCode, done.errorMessage]).toEqual([null, null]);
      expect(done).toMatchObject({ status: "completed", fileName: "cover.png" });
      const path = fileURLToPath(done.outputUri!);
      const { stdout } = await promisify(execFile)(ffprobe, [
        ...["-v", "error", "-show_entries", "stream=codec_name,width,height"],
        ...["-of", "csv=p=0", path],
      ]);
      expect(stdout.trim()).toBe("png,1920,1080");
      const { handle } = service!;
      const link = (await (
        await fetch(
          `${handle.origin}/api/projects/${snapshot.projectId}/renders/${job.id}/file-url`,
          { headers: { Authorization: `Bearer ${handle.sessionToken}` } },
        )
      ).json()) as { url: string };
      const picture = await fetch(`${handle.origin}${link.url}`);
      expect([picture.status, picture.headers.get("content-type")]).toEqual([200, "image/png"]);
      expect((await picture.arrayBuffer()).byteLength).toBe(done.outputSizeBytes);
      // A video of titles only also needs no media file: FFmpeg draws the canvas itself.
      const video = create(api, snapshot, { fileName: "titles" }).body.render;
      await api.renders.whenIdle();
      expect(api.renders.get(snapshot.projectId, video.id)).toMatchObject({
        status: "completed",
        errorCode: null,
      });
    }, 60_000);
  },
);
