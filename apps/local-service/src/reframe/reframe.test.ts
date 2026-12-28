/*
 * Automatic reframing through the local service (Requirements 6.4–6.6): a real video is
 * generated and imported, a vertical version made, and the designated subject followed
 * by the local tracker. The crop and the flagged ranges arrive as one undoable edit.
 */
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { CONTRACT_SCHEMA_VERSION, type ProjectSnapshotV1 } from "@opencut/contracts";
import { resolveMediaExecutable, type SubjectTrackRequest } from "@opencut/media-process";
import { FakeClock } from "@opencut/test-fixtures/clock";
import { flaggedRanges } from "@opencut/timeline-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { startProjectService, type ProjectApi } from "../projects/project-api.js";
import type { LocalServiceHandle } from "../server.js";
import { REFRAME_ERROR_CODES, type SubjectTracker } from "./reframe-service.js";

const ffmpegAvailable = await resolveMediaExecutable("ffmpeg").then(
  () => true,
  () => false,
);
const ffprobeAvailable = await resolveMediaExecutable("ffprobe").then(
  () => true,
  () => false,
);

let workspace: string;
let mediaRoot: string;
let service: { handle: LocalServiceHandle; api: ProjectApi } | undefined;
let keys = 0;
const key = (prefix: string) => `${prefix}-${String(++keys)}`;

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-reframe-")));
  mediaRoot = join(workspace, "media");
  await mkdir(mediaRoot);
});

afterEach(async () => {
  await service?.handle.close();
  service = undefined;
  await rm(workspace, { recursive: true, force: true });
});

async function start(tracker?: SubjectTracker) {
  service = await startProjectService(
    { dataRoot: join(workspace, "data") },
    {
      autosave: { timers: new FakeClock(Date.now()) },
      assetImport: { mediaRoots: [mediaRoot] },
      ...(tracker === undefined ? {} : { reframe: { tracker } }),
    },
  );
  return service.api;
}

/** 320x180, 4 s at 8 fps: a textured box moves right from x=40 and vanishes after 3 s. */
async function movingBox(): Promise<string> {
  const path = join(mediaRoot, "moving box.webm");
  await promisify(execFile)(await resolveMediaExecutable("ffmpeg"), [
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=0x202020:s=320x180:d=4:r=8",
    "-f",
    "lavfi",
    "-i",
    "testsrc2=s=40x40:d=4:r=8",
    "-filter_complex",
    "[0][1]overlay=x='40+50*t':y=70:enable='lt(t,3)'",
    "-c:v",
    "libvpx-vp9",
    "-lossless",
    "1",
    "-deadline",
    "realtime",
    path,
  ]);
  return path;
}

async function verticalLesson(api: ProjectApi, path: string): Promise<ProjectSnapshotV1> {
  let snapshot = (
    await api.service.createProject(
      { schemaVersion: CONTRACT_SCHEMA_VERSION, name: "Reframe", autosaveInactivityMs: 600_000 },
      key("create"),
    )
  ).body.snapshot;
  const imported = await api.service.importAssets(snapshot.projectId, {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    sourceUris: [path],
    idempotencyKey: key("import"),
  });
  const asset = imported.body.accepted[0]?.asset;
  if (asset === undefined) throw new Error(`Import failed: ${JSON.stringify(imported.body)}`);
  snapshot = api.service.loadProject(snapshot.projectId);
  const apply = (
    command: Parameters<ProjectApi["service"]["applyCommand"]>[1]["envelope"]["command"],
  ) => {
    const id = key("cmd");
    snapshot = api.service.applyCommand(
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
  };
  apply({
    type: "add_clip",
    variantId: snapshot.activeVariantId,
    trackId: "track-video-1",
    clip: {
      id: "box",
      assetId: asset.id,
      timelineStartUs: 0,
      timelineDurationUs: 4_000_000,
      sourceStartUs: 0,
      sourceDurationUs: 4_000_000,
      transform: null,
      gain: null,
      generatedContent: null,
    },
  });
  apply({
    type: "create_variant",
    sourceVariantId: snapshot.activeVariantId,
    variantId: "vertical",
    aspectRatio: "9:16",
    name: "TikTok",
  });
  return snapshot;
}

describe.skipIf(!ffmpegAvailable || !ffprobeAvailable)("automatic reframing", () => {
  it("follows the subject with the local tracker and flags where it disappears", async () => {
    const api = await start();
    const snapshot = await verticalLesson(api, await movingBox());
    const response = await fetch(
      `${service!.handle.origin}/api/projects/${snapshot.projectId}/reframes`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${service!.handle.sessionToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "reframe-1",
        },
        body: JSON.stringify({
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          variantId: "vertical",
          clipId: "box",
          subject: { x: 60 / 320, y: 90 / 180 },
          designatedAtSourceUs: 0,
          expectedRevision: snapshot.revision,
          idempotencyKey: "reframe-1",
        }),
      },
    );
    expect(response.status).toBe(200);
    const after = api.service.loadProject(snapshot.projectId);
    expect(after.revision).toBe(snapshot.revision + 1);
    const variant = after.variants["vertical"]!;
    const reframed = variant.reframes?.["box"];
    expect(reframed).toMatchObject({ method: "tracked", subject: { x: 60 / 320, y: 0.5 } });
    // The box is lost after 3 s; where it is visible, it moves right out of a fixed crop.
    const lost = reframed?.flaggedSourceRanges.filter((range) => range.reason === "subject_lost");
    expect(lost?.length).toBe(1);
    expect(lost?.[0]?.startUs).toBeGreaterThanOrEqual(2_900_000);
    expect(lost?.[0]?.endUs).toBe(4_000_000);
    expect(flaggedRanges(variant).length).toBeGreaterThan(0);
    const crop = variant.tracks.find((track) => track.id === "track-video-1")?.clips[0]?.transform;
    expect(1 - (crop?.cropLeft ?? 0) - (crop?.cropRight ?? 0)).toBeCloseTo(9 / 16 / (16 / 9), 4);
    // The horizontal version and timing are untouched; temporary frames are gone.
    expect(after.variants[variant.derivedFromVariantId!]).toEqual(
      snapshot.variants[variant.derivedFromVariantId!],
    );
    expect(variant.durationUs).toBe(snapshot.variants["vertical"]!.durationUs);
    const temporary = join(workspace, "data", "projects", snapshot.projectId, "tmp");
    expect(await readdir(temporary).catch(() => [])).toEqual([]);

    // One undo removes the crop and the flags together.
    const undone = api.service.undo(snapshot.projectId, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      expectedRevision: after.revision,
      idempotencyKey: key("undo"),
    }).body.snapshot;
    expect(undone.variants["vertical"]).toEqual(snapshot.variants["vertical"]);
  });

  it("passes the clip's range and subject to the tracker, and reports tracker failures", async () => {
    const requests: SubjectTrackRequest[] = [];
    let fail: Error | null = null;
    const api = await start(async (request) => {
      requests.push(request);
      if (fail !== null) throw fail;
      return [
        { sourceUs: 0, point: { x: 0.5, y: 0.5 } },
        { sourceUs: 1_000_000, point: null },
        { sourceUs: 2_000_000, point: { x: 0.5, y: 0.5 } },
      ];
    });
    const snapshot = await verticalLesson(api, await movingBox());
    const body = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      variantId: "vertical",
      clipId: "box",
      subject: { x: 0.5, y: 0.5 },
      designatedAtSourceUs: 9_000_000,
      expectedRevision: snapshot.revision,
    } as const;

    const post = (idempotencyKey: string, revision = snapshot.revision) =>
      fetch(`${service!.handle.origin}/api/projects/${snapshot.projectId}/reframes`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${service!.handle.sessionToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": idempotencyKey,
        },
        body: JSON.stringify({ ...body, expectedRevision: revision, idempotencyKey }),
      });
    expect((await post("r-1")).status).toBe(200);
    expect(requests[0]).toMatchObject({
      sourceStartUs: 0,
      sourceDurationUs: 4_000_000,
      sourceWidth: 320,
      sourceHeight: 180,
      subject: { x: 0.5, y: 0.5 },
      // Clamped into the clip.
      designatedAtSourceUs: 3_999_999,
    });
    expect(requests[0]?.inputPath).toBe(join(mediaRoot, "moving box.webm"));
    const after = api.service.loadProject(snapshot.projectId);
    expect(after.variants["vertical"]?.reframes?.["box"]?.flaggedSourceRanges).toEqual([
      { startUs: 1_000_000, endUs: 2_000_000, reason: "subject_lost" },
    ]);

    // A stale revision is refused before tracking; a tracker failure changes nothing.
    expect((await post("r-2", snapshot.revision)).status).toBe(409);
    expect(requests).toHaveLength(1);
    fail = new Error("decoder exploded");
    const failed = await post("r-3", after.revision);
    expect(failed.status).toBe(422);
    expect(
      ((await failed.json()) as { error: { code: string; message: string } }).error,
    ).toMatchObject({
      code: REFRAME_ERROR_CODES.trackingFailed,
      message:
        "OpenCut could not read the clip's video to follow the subject. Nothing was changed.",
    });
    expect(api.service.loadProject(snapshot.projectId).revision).toBe(after.revision);
  });
});
