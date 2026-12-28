/*
 * The focused MVP end to end (Requirements 1.2, 1.5, 2.2, 3.1, 3.4, 4.4, 5.6, 6.3, 8.7,
 * 8.8, 9.2): one fixture lesson goes through import and proxy creation, Timeline edits,
 * transcription, caption edits, selective approval of an AI plan, an MCP lookup that a
 * plan change depends on, a TikTok version, save and reopen, and both exports.
 *
 * Everything runs for real: the HTTP service, media and render worker processes, FFmpeg,
 * the built-in education planner, the fixture MCP server over stdio, and SQLite. Only the
 * transcription provider is a local fake. Skipped without FFmpeg or the compiled workers.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  CONTRACT_SCHEMA_VERSION,
  type EditCommandV1,
  type ProjectSnapshotV1,
} from "@opencut/contracts";
import { EducationEditPlanner, FakeTranscriptionProvider } from "@opencut/ai-orchestrator";
import { MemorySecretStore } from "@opencut/mcp-host";
import { resolveMediaExecutable } from "@opencut/media-process";
import { createForkedMediaWorkerLauncher } from "@opencut/media-worker";
import { createForkedRenderWorkerLauncher } from "@opencut/render-worker";
import { FakeClock } from "@opencut/test-fixtures/clock";
import { buildLayoutCommand, generateCaptionClips } from "@opencut/timeline-core";
import { afterAll, describe, expect, it } from "vitest";

import { startProjectService, type ProjectApi } from "../projects/project-api.js";
import type { LocalServiceHandle } from "../server.js";

const S = 1_000_000;
const run = promisify(execFile);
const RENDER_WORKER = fileURLToPath(
  new URL("../../../../workers/render-worker/dist/worker-main.js", import.meta.url),
);
const MEDIA_WORKER = fileURLToPath(
  new URL("../../../../workers/media-worker/dist/worker-main.js", import.meta.url),
);
const MCP_FIXTURE = fileURLToPath(
  new URL("../../../../packages/mcp-host/test-fixtures/stdio-server.mjs", import.meta.url),
);
const tools = await Promise.all([
  resolveMediaExecutable("ffmpeg"),
  resolveMediaExecutable("ffprobe"),
]).then(
  ([ffmpeg, ffprobe]) => ({ ffmpeg, ffprobe }),
  () => null,
);
const enabled = tools !== null && existsSync(RENDER_WORKER) && existsSync(MEDIA_WORKER);

let workspace: string | undefined;
let service: { handle: LocalServiceHandle; api: ProjectApi } | undefined;
const secrets = new MemorySecretStore();
let keys = 0;
const key = (prefix: string) => `${prefix}-${String(++keys)}`;

afterAll(async () => {
  await service?.handle.close();
  if (workspace !== undefined) await rm(workspace, { recursive: true, force: true });
});

async function start(dataRoot: string, mediaRoot: string): Promise<ProjectApi> {
  service = await startProjectService(
    { dataRoot },
    {
      autosave: { timers: new FakeClock(Date.now()) },
      assetImport: { mediaRoots: [mediaRoot] },
      mediaJobs: {
        launcher: createForkedMediaWorkerLauncher({
          entryPath: MEDIA_WORKER,
          tools: { ffmpegPath: tools!.ffmpeg, ffprobePath: tools!.ffprobe },
        }),
      },
      transcription: { providers: [new FakeTranscriptionProvider()] },
      ai: { providers: [new EducationEditPlanner()] },
      mcp: { secrets },
      renders: {
        launcher: createForkedRenderWorkerLauncher({
          entryPath: RENDER_WORKER,
          tools: { ffmpegPath: tools!.ffmpeg, ffprobePath: tools!.ffprobe },
        }),
      },
    },
  );
  return service.api;
}

async function until<T>(
  read: () => T,
  done: (value: T) => boolean,
  timeoutMs = 60_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (done(value)) return value;
    if (Date.now() > deadline)
      throw new Error(`Timed out; last value: ${JSON.stringify(value).slice(0, 400)}`);
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe.skipIf(!enabled)("the focused MVP, end to end", () => {
  it("takes one lesson from import to YouTube and TikTok exports", async () => {
    workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-mvp-")));
    const mediaRoot = join(workspace, "media");
    const dataRoot = join(workspace, "data");
    await mkdir(mediaRoot);
    // 1080p is above the 1280x720 Preview limit, so import must create a proxy.
    const lecture = join(mediaRoot, "lecture.mp4");
    const slide = join(mediaRoot, "title slide.png");
    await run(tools!.ffmpeg, [
      "-nostdin",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=1920x1080:r=30:d=8",
      "-f",
      "lavfi",
      "-i",
      "sine=f=330:d=8",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-shortest",
      lecture,
    ]);
    await run(tools!.ffmpeg, [
      "-nostdin",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x1a73e8:s=1280x720:d=1",
      "-frames:v",
      "1",
      slide,
    ]);

    let api = await start(dataRoot, mediaRoot);
    let snapshot = (
      await api.service.createProject(
        {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          name: "Fractions 101",
          autosaveInactivityMs: 600_000,
        },
        key("create"),
      )
    ).body.snapshot;
    const { projectId } = snapshot;
    const apply = (command: EditCommandV1): ProjectSnapshotV1 => {
      const id = key("cmd");
      snapshot = api.service.applyCommand(
        projectId,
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
      return snapshot;
    };

    // 1. Import, with proxy creation by the media worker (Requirements 1.2, 1.5).
    const imported = await api.service.importAssets(projectId, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      sourceUris: [lecture, slide],
      idempotencyKey: key("import"),
    });
    expect(imported.body.rejected).toEqual([]);
    const [lectureAsset, slideAsset] = imported.body.accepted.map((item) => item.asset);
    await until(
      () => api.service.loadProject(projectId).assets[lectureAsset!.id]?.proxy?.status,
      (status) => status === "ready" || status === "failed",
      90_000,
    );
    snapshot = api.service.loadProject(projectId);
    expect(snapshot.assets[lectureAsset!.id]?.proxy).toMatchObject({
      status: "ready",
      codec: "h264",
    });

    // 2. Timeline edits (Requirement 2.2): add, split, trim, and a title slide.
    const variantId = snapshot.activeVariantId;
    apply({
      type: "add_clip",
      variantId,
      trackId: "track-video-1",
      clip: {
        id: "lecture",
        assetId: lectureAsset!.id,
        timelineStartUs: 0,
        timelineDurationUs: 8 * S,
        sourceStartUs: 0,
        sourceDurationUs: 8 * S,
        transform: null,
        gain: 1,
        generatedContent: null,
      },
    });
    apply({
      type: "split_clip",
      variantId,
      trackId: "track-video-1",
      clipId: "lecture",
      splitAtUs: 4 * S,
      rightClipId: "lecture-b",
    });
    apply({
      type: "trim_clip",
      variantId,
      trackId: "track-video-1",
      clipId: "lecture-b",
      timelineStartUs: 4 * S,
      timelineDurationUs: 3 * S,
      sourceStartUs: 4 * S,
      sourceDurationUs: 3 * S,
    });
    apply({
      type: "add_clip",
      variantId,
      trackId: "track-graphic-1",
      clip: {
        id: "slide",
        assetId: slideAsset!.id,
        timelineStartUs: 0,
        timelineDurationUs: S,
        sourceStartUs: 0,
        sourceDurationUs: S,
        transform: {
          x: 0.3,
          y: -0.3,
          scale: 0.3,
          rotationDeg: 0,
          cropTop: 0,
          cropRight: 0,
          cropBottom: 0,
          cropLeft: 0,
        },
        gain: null,
        generatedContent: null,
      },
    });
    expect(snapshot.variants[variantId]?.durationUs).toBe(7 * S);

    // 3. Transcription with consent first (Requirement 3.1).
    const consent = api.transcription.createConsent(projectId, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      providerId: api.transcription.listProviders()[0]!.id,
      assetId: lectureAsset!.id,
      ranges: [],
      idempotencyKey: key("consent"),
    }).body.consent;
    const transcription = api.transcription.create(projectId, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      assetId: lectureAsset!.id,
      ranges: consent.ranges,
      language: "en",
      consentRecordId: consent.id,
      idempotencyKey: key("transcribe"),
    }).body.transcription;
    await until(
      () => api.transcription.get(projectId, transcription.id).status,
      (status) => ["completed", "partial", "failed"].includes(status),
      90_000,
    );
    expect(api.transcription.get(projectId, transcription.id).status).toBe("completed");
    snapshot = api.service.loadProject(projectId);
    const transcriptId = Object.keys(snapshot.transcripts)[0]!;

    // 4. Captions from the transcript, then one caption edited (Requirement 3.4).
    const style = {
      fontFamily: "sans-serif",
      fontSizePx: 48,
      color: "#ffffff",
      backgroundColor: "rgba(0, 0, 0, 0.6)",
      align: "center" as const,
    };
    const captions = generateCaptionClips(snapshot, transcriptId, { style, idPrefix: "caption" });
    expect(captions.length).toBeGreaterThan(0);
    apply({ type: "set_caption_clips", variantId, trackId: "track-caption-1", clips: captions });
    const first = captions[0]!;
    apply({
      type: "update_caption",
      variantId,
      trackId: "track-caption-1",
      clipId: first.id,
      text: "Fractions: halves and quarters",
      range: {
        startUs: first.timelineStartUs,
        endUs: first.timelineStartUs + first.timelineDurationUs,
      },
      style,
    });

    // 5. An AI plan; only some changes are approved (Requirement 4.4).
    const disclosure = api.aiPlans.createDisclosure(projectId, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      providerId: "education-local",
      selectedRanges: [],
      idempotencyKey: key("disclose"),
    }).body.disclosure;
    const created = api.aiPlans.createPlan(projectId, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      request: "Add chapters and a title card",
      expectedRevision: snapshot.revision,
      selectedRanges: [],
      disclosureRecordId: disclosure.id,
      idempotencyKey: key("plan"),
    }).body.plan;
    await api.aiPlans.whenIdle();
    const plan = api.aiPlans.get(projectId, created.id);
    expect(plan.status).toBe("ready");
    expect(plan.items.length).toBeGreaterThanOrEqual(2);

    // 6. An MCP lookup the first change depends on, run after consent (Requirement 5.6).
    const server = (
      await api.mcp.createServer({
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        name: "Math glossary",
        transport: {
          type: "stdio",
          command: process.execPath,
          args: [MCP_FIXTURE, "require-token"],
          cwd: null,
          env: {},
          secretEnv: { API_TOKEN: "tok-expected-123" },
        },
        idempotencyKey: key("server"),
      })
    ).body.server;
    await api.mcp.decideConsent(projectId, server.id, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      decision: "grant",
      idempotencyKey: key("grant"),
    });
    await api.mcp.discover(projectId, server.id);
    const [approvedItem, rejectedItem] = plan.items;
    const lookup = (
      await api.toolCalls.propose(projectId, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        serverId: server.id,
        toolName: "lookup_definition",
        purpose: "Define a term for the chapter title",
        inputs: { term: "fraction" },
        planId: plan.id,
        dependentPlanItemIds: [approvedItem!.id],
        idempotencyKey: key("call"),
      })
    ).body.toolCall;
    await api.toolCalls.whenIdle();
    expect(api.toolCalls.get(projectId, lookup.id)).toMatchObject({
      status: "succeeded",
      result: { content: [{ type: "text", text: "fraction: a definition" }] },
    });
    snapshot = api.service.loadProject(projectId);
    const decided = api.aiPlans.decide(projectId, plan.id, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      decisions: [
        { itemId: approvedItem!.id, decision: "approved" },
        { itemId: rejectedItem!.id, decision: "rejected" },
      ],
      expectedRevision: snapshot.revision,
      idempotencyKey: key("decide"),
    });
    expect(
      Object.fromEntries(decided.results.map((result) => [result.itemId, result.outcome])),
    ).toEqual({
      [approvedItem!.id]: "applied",
      [rejectedItem!.id]: "rejected",
    });
    snapshot = api.service.loadProject(projectId);
    const aiEntries = snapshot.history.entries.filter((entry) => entry.envelope.actor === "ai");
    expect(aiEntries).toHaveLength(1);

    // 7. A TikTok version, with the original kept (Requirement 6.3).
    const horizontal = structuredClone(snapshot.variants[variantId]!);
    apply({
      type: "create_variant",
      sourceVariantId: variantId,
      variantId: "tiktok",
      aspectRatio: "9:16",
      name: "TikTok",
    });
    apply(
      buildLayoutCommand(snapshot, "tiktok", "tiktok_fill", {
        main: ["lecture", "lecture-b"],
        captions: captions.map((clip) => clip.id),
      }),
    );
    expect(snapshot.variants[variantId]).toEqual(horizontal);
    apply({ type: "select_variant", variantId });

    // 8. Save, then restart the service and reopen (Requirement 9.2).
    const saved = await api.service.save(projectId, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      expectedRevision: snapshot.revision,
      idempotencyKey: key("save"),
    });
    expect(saved.body.revision).toBe(snapshot.revision);
    const beforeRestart = snapshot;
    await service!.handle.close();
    service = undefined;
    api = await start(dataRoot, mediaRoot);
    const reopened = api.service.loadProject(projectId);
    expect(reopened).toEqual(beforeRestart);
    snapshot = reopened;

    // 9. Both exports (Requirements 8.7, 8.8).
    const exportOf = (preset: "youtube" | "tiktok", exportVariant: string) =>
      api.renders.create(projectId, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        projectRevision: snapshot.revision,
        variantId: exportVariant,
        preset,
        fileName: `fractions-${preset}`,
        idempotencyKey: key("render"),
      }).body.render;
    const youtube = exportOf("youtube", variantId);
    const tiktok = exportOf("tiktok", "tiktok");
    for (const job of [youtube, tiktok]) {
      const done = await until(
        () => api.renders.get(projectId, job.id),
        (current) => ["completed", "failed", "cancelled"].includes(current.status),
        120_000,
      );
      expect(done, done.errorMessage ?? "").toMatchObject({ status: "completed" });
      const path = fileURLToPath(done.outputUri!);
      const { stdout } = await run(tools!.ffprobe, [
        "-v",
        "error",
        "-show_entries",
        "stream=codec_name,width,height:format=duration",
        "-of",
        "json",
        path,
      ]);
      const probe = JSON.parse(stdout) as {
        streams: { codec_name: string; width?: number; height?: number }[];
        format: { duration: string };
      };
      const [width, height] = job.preset === "youtube" ? [1920, 1080] : [1080, 1920];
      expect(
        probe.streams.map((stream) => [
          stream.codec_name,
          stream.width ?? null,
          stream.height ?? null,
        ]),
      ).toEqual([
        ["h264", width, height],
        ["aac", null, null],
      ]);
      expect(Math.abs(Number(probe.format.duration) - 7)).toBeLessThan(0.15);
    }
    // Exporting changed nothing.
    expect(api.service.loadProject(projectId)).toEqual(reopened);
  }, 300_000);
});
