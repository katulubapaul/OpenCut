import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  CONTRACT_SCHEMA_VERSION,
  ImportAssetsResponseV1Schema,
  StructuredErrorSchema,
  WebSocketEventV1Schema,
  type ImportAssetsResponseV1,
  type ProjectSnapshotV1,
} from "@opencut/contracts";
import { createMediaProcessAdapters, MEDIA_PROCESS_ERROR_CODES } from "@opencut/media-process";
import { ProjectRepository } from "@opencut/project-store/repository";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { ProjectSnapshotResponseSchema } from "../../../editor-web/src/api/responses.js";
import { createServiceClient } from "../../../editor-web/src/api/service-client.js";
import {
  createFakeSpawn,
  type FakeSpawnCall,
} from "../../../../packages/media-process/src/testing/fake-spawn.js";
import type { LocalServiceHandle } from "../server.js";
import type { AssetImportMedia } from "./asset-import.js";
import { startProjectService } from "./project-api.js";

const WAV_PROBE = {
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
};

function videoProbe(formatName: string, videoCodec: string) {
  return {
    streams: [
      {
        index: 0,
        codec_type: "video",
        codec_name: videoCodec,
        width: 1920,
        height: 1080,
        avg_frame_rate: "30/1",
        duration: "2.000000",
      },
      {
        index: 1,
        codec_type: "audio",
        codec_name: "aac",
        sample_rate: "48000",
        channels: 2,
        duration: "2.000000",
      },
    ],
    format: { format_name: formatName, duration: "2.000000" },
  };
}

/** Fake FFprobe output keyed by file name. Files not listed fail like corrupt input. */
const PROBES: Readonly<Record<string, unknown>> = {
  [MEDIA_FIXTURES.spokenAudio.name]: WAV_PROBE,
  [MEDIA_FIXTURES.youtubeImage.name]: {
    streams: [{ index: 0, codec_type: "video", codec_name: "ppm", width: 160, height: 90 }],
    format: { format_name: "ppm_pipe" },
  },
  "lesson.mp4": videoProbe("mov,mp4,m4a,3gp,3g2,mj2", "h264"),
  "lecture.avi": videoProbe("avi", "h264"),
  "old-tape.mp4": videoProbe("mov,mp4,m4a,3gp,3g2,mj2", "mpeg2video"),
};

let workspace: string;
let dataRoot: string;
let mediaRoot: string;
let outsideRoot: string;
let ffprobePath: string;
let calls: FakeSpawnCall[];
const handles: LocalServiceHandle[] = [];

function fakeMedia(): AssetImportMedia {
  const fake = createFakeSpawn((child, call) => {
    const input = call.args.at(-1)?.replace(/^file:/, "") ?? "";
    const probe = PROBES[basename(input)];
    if (probe === undefined) {
      child.stderr.write(`${input}: Invalid data found when processing input\n`);
      void child.exit(1);
      return;
    }
    child.stdout.write(JSON.stringify(probe));
    void child.exit(0);
  });
  calls = fake.calls;
  return createMediaProcessAdapters({
    ffprobePath,
    environment: { PATH: join(workspace, "bin") },
    spawn: fake.spawn,
  });
}

async function start(media: AssetImportMedia = fakeMedia()): Promise<LocalServiceHandle> {
  const { handle } = await startProjectService(
    { dataRoot },
    { assetImport: { media, mediaRoots: [mediaRoot] } },
  );
  handles.push(handle);
  return handle;
}

const FIXED_TIME = new Date("2024-01-01T00:00:00Z");

async function writeMedia(name: string, bytes: Uint8Array | string, root = mediaRoot) {
  const path = join(root, name);
  await writeFile(path, bytes);
  await utimes(path, FIXED_TIME, FIXED_TIME);
  return path;
}

interface JsonResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly json: unknown;
}

async function post(
  service: LocalServiceHandle,
  path: string,
  body: unknown,
  key: string,
): Promise<JsonResponse> {
  const response = await fetch(`${service.origin}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${service.sessionToken}`,
      "Content-Type": "application/json",
      "Idempotency-Key": key,
    },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, json: JSON.parse(text) };
}

function importAssets(
  service: LocalServiceHandle,
  projectId: string,
  sourceUris: string[],
  key: string,
  headerKey = key,
): Promise<JsonResponse> {
  return post(
    service,
    `/api/projects/${projectId}/assets`,
    { schemaVersion: CONTRACT_SCHEMA_VERSION, sourceUris, idempotencyKey: key },
    headerKey,
  );
}

function resultOf(response: JsonResponse): ImportAssetsResponseV1 {
  return ImportAssetsResponseV1Schema.parse(response.json);
}

function errorOf(response: JsonResponse) {
  return z.object({ error: StructuredErrorSchema }).strict().parse(response.json).error;
}

async function createProject(service: LocalServiceHandle): Promise<ProjectSnapshotV1> {
  const response = await post(
    service,
    "/api/projects",
    { schemaVersion: CONTRACT_SCHEMA_VERSION, name: "Lesson", autosaveInactivityMs: 60_000 },
    globalThis.crypto.randomUUID(),
  );
  expect(response.status).toBe(201);
  return ProjectSnapshotResponseSchema.parse(response.json).snapshot;
}

async function loadProject(service: LocalServiceHandle, projectId: string) {
  const response = await fetch(`${service.origin}/api/projects/${projectId}`, {
    headers: { Authorization: `Bearer ${service.sessionToken}` },
  });
  return ProjectSnapshotResponseSchema.parse(await response.json()).snapshot;
}

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-asset-import-")));
  dataRoot = join(workspace, "data");
  mediaRoot = join(workspace, "creator media");
  outsideRoot = join(workspace, "outside");
  await Promise.all(
    [dataRoot, mediaRoot, outsideRoot, join(workspace, "bin")].map((directory) =>
      mkdir(directory, { recursive: true }),
    ),
  );
  ffprobePath = join(workspace, "bin", process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
  await writeFile(ffprobePath, "not a real executable");
  await chmod(ffprobePath, 0o755);
});

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  await rm(workspace, { recursive: true, force: true });
});

describe("POST /api/projects/:projectId/assets", () => {
  it("registers supported files and explains every rejected file in a mixed batch", async () => {
    const service = await start();
    const project = await createProject(service);
    const wav = await writeMedia(MEDIA_FIXTURES.spokenAudio.name, MEDIA_FIXTURES.spokenAudio.bytes);
    const ppm = await writeMedia(
      MEDIA_FIXTURES.youtubeImage.name,
      MEDIA_FIXTURES.youtubeImage.bytes,
    );
    const mp4 = await writeMedia("lesson.mp4", "fake h264 bytes");
    const corrupt = await writeMedia(
      MEDIA_FIXTURES.corruptVideo.name,
      MEDIA_FIXTURES.corruptVideo.bytes,
    );
    const unsupported = await writeMedia(
      MEDIA_FIXTURES.unsupportedDocument.name,
      MEDIA_FIXTURES.unsupportedDocument.bytes,
    );
    const avi = await writeMedia("lecture.avi", "fake avi bytes");
    const mpeg2 = await writeMedia("old-tape.mp4", "fake mpeg2 bytes");
    const outside = await writeMedia("private.wav", MEDIA_FIXTURES.spokenAudio.bytes, outsideRoot);

    const response = await importAssets(
      service,
      project.projectId,
      [
        pathToFileURL(wav).href,
        ppm,
        mp4,
        corrupt,
        unsupported,
        avi,
        mpeg2,
        outside,
        join(mediaRoot, "missing.wav"),
        "relative/clip.mp4",
      ],
      "import-mixed",
    );

    expect(response.status).toBe(201);
    const result = resultOf(response);
    expect(result.revision).toBe(1);
    expect(
      result.accepted.map(({ index, displayName, status, asset }) => [
        index,
        displayName,
        status,
        asset.kind,
      ]),
    ).toEqual([
      [0, "spoken-audio.wav", "created", "audio"],
      [1, "youtube-16x9.ppm", "created", "image"],
      [2, "lesson.mp4", "created", "video"],
    ]);
    const [audio] = result.accepted;
    expect(audio?.asset).toMatchObject({
      sourceUri: pathToFileURL(wav).href,
      proxy: null,
      availability: "available",
      probe: { format: "wav", durationUs: 250_000 },
    });
    expect(audio?.asset.fingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);

    expect(
      result.rejected.map(({ index, displayName, code }) => [index, displayName, code]),
    ).toEqual([
      [3, "corrupt-video.mp4", MEDIA_PROCESS_ERROR_CODES.unsupportedInput],
      [4, "unsupported.xyz", MEDIA_PROCESS_ERROR_CODES.unsupportedInput],
      [5, "lecture.avi", MEDIA_PROCESS_ERROR_CODES.unsupportedFormat],
      [6, "old-tape.mp4", MEDIA_PROCESS_ERROR_CODES.unsupportedCodec],
      [7, "private.wav", MEDIA_PROCESS_ERROR_CODES.pathRejected],
      [8, "missing.wav", MEDIA_PROCESS_ERROR_CODES.inputMissing],
      [9, "clip.mp4", MEDIA_PROCESS_ERROR_CODES.pathRejected],
    ]);
    const messages = new Map(result.rejected.map((item) => [item.index, item.message]));
    expect(messages.get(5)).toMatch(/file format "avi" is not supported/);
    expect(messages.get(6)).toMatch(/video codec "mpeg2video" is not supported/);
    const rejectedJson = JSON.stringify(result.rejected);
    for (const root of [workspace, mediaRoot, outsideRoot, dataRoot]) {
      expect(rejectedJson).not.toContain(root);
      expect(rejectedJson).not.toContain(root.replaceAll("\\", "\\\\"));
    }

    const snapshot = await loadProject(service, project.projectId);
    expect(snapshot.revision).toBe(1);
    expect(Object.keys(snapshot.assets).sort()).toEqual(
      result.accepted.map(({ asset }) => asset.id).sort(),
    );
    expect(snapshot.history).toEqual(project.history);

    const commands = new ProjectRepository(service.storage.database).listCommands(
      project.projectId,
    );
    expect(commands.map(({ revision, operation }) => [revision, operation])).toEqual([
      [0, "create"],
      [1, "import_assets"],
    ]);
    const events = (
      service.storage.database
        .prepare("SELECT event_json FROM outbox_events WHERE project_id = ? ORDER BY sequence")
        .all(project.projectId) as { event_json: string }[]
    ).map((row) => WebSocketEventV1Schema.parse(JSON.parse(row.event_json)));
    expect(events.filter((event) => event.type === "project.revision_changed")).toEqual([
      expect.objectContaining({
        payload: { revision: 1, commandId: commands[1]?.operationId },
      }),
    ]);
    // The import started the autosave countdown like any other committed change.
    expect(events.at(-1)).toMatchObject({
      type: "project.autosave_changed",
      payload: { status: "pending" },
    });
  });

  it("leaves source bytes and modification times unchanged", async () => {
    const service = await start();
    const project = await createProject(service);
    const fixtures = [MEDIA_FIXTURES.spokenAudio, MEDIA_FIXTURES.youtubeImage];
    const paths = await Promise.all(fixtures.map((f) => writeMedia(f.name, f.bytes)));

    const response = await importAssets(service, project.projectId, paths, "import-bytes");

    expect(response.status).toBe(201);
    for (const [index, path] of paths.entries()) {
      expect(new Uint8Array(await readFile(path))).toEqual(fixtures[index]?.bytes);
      expect((await stat(path)).mtime.getTime()).toBe(FIXED_TIME.getTime());
    }
  });

  it("returns the existing asset when the same file is imported again", async () => {
    const service = await start();
    const project = await createProject(service);
    const wav = await writeMedia(MEDIA_FIXTURES.spokenAudio.name, MEDIA_FIXTURES.spokenAudio.bytes);
    const mp4 = await writeMedia("lesson.mp4", "fake h264 bytes");
    // The editor's real client, so the response contract is pinned on both sides.
    const client = createServiceClient({
      baseUrl: service.origin,
      sessionToken: service.sessionToken,
    });

    const first = await client.importAssets(project.projectId, {
      sourceUris: [wav],
      idempotencyKey: "import-first",
    });
    const again = await client.importAssets(project.projectId, {
      sourceUris: [pathToFileURL(wav).href, mp4, wav],
      idempotencyKey: "import-again",
    });

    const original = first.accepted[0]?.asset;
    expect(first.revision).toBe(1);
    expect(again.revision).toBe(2);
    expect(again.accepted.map(({ status, asset }) => [status, asset.id])).toEqual([
      ["existing", original?.id],
      ["created", again.accepted[1]?.asset.id],
      ["existing", original?.id],
    ]);

    const unchanged = await client.importAssets(project.projectId, {
      sourceUris: [wav],
      idempotencyKey: "import-unchanged",
    });
    expect(unchanged).toMatchObject({ revision: 2, rejected: [] });
    expect(unchanged.accepted[0]).toMatchObject({ status: "existing", asset: original });
    const snapshot = await loadProject(service, project.projectId);
    expect(snapshot.revision).toBe(2);
    expect(Object.keys(snapshot.assets)).toHaveLength(2);

    // New bytes at the same path are a different source; the original record is kept.
    await writeMedia(
      MEDIA_FIXTURES.spokenAudio.name,
      MEDIA_FIXTURES.spokenAudio.bytes.slice(0, 100),
    );
    const changed = await client.importAssets(project.projectId, {
      sourceUris: [wav],
      idempotencyKey: "import-changed",
    });
    expect(changed.accepted[0]?.status).toBe("created");
    expect(changed.accepted[0]?.asset.id).not.toBe(original?.id);
    expect((await loadProject(service, project.projectId)).assets[original?.id ?? ""]).toEqual(
      original,
    );
  });

  it("replays an identical retry and rejects reused or mismatched idempotency keys", async () => {
    const service = await start();
    const project = await createProject(service);
    const wav = await writeMedia(MEDIA_FIXTURES.spokenAudio.name, MEDIA_FIXTURES.spokenAudio.bytes);

    const first = await importAssets(service, project.projectId, [wav], "import-retry");
    const probesAfterFirst = calls.length;
    const retry = await importAssets(service, project.projectId, [wav], "import-retry");

    expect(retry.status).toBe(first.status);
    expect(retry.json).toEqual(first.json);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect(calls).toHaveLength(probesAfterFirst);
    expect((await loadProject(service, project.projectId)).revision).toBe(1);

    const conflict = await importAssets(
      service,
      project.projectId,
      [wav, join(mediaRoot, "other.wav")],
      "import-retry",
    );
    expect(conflict.status).toBe(409);
    expect(errorOf(conflict).code).toBe("IDEMPOTENCY_KEY_CONFLICT");

    const mismatch = await importAssets(service, project.projectId, [wav], "body-key", "header");
    expect(mismatch.status).toBe(400);
    expect(errorOf(mismatch).code).toBe("IDEMPOTENCY_KEY_MISMATCH");

    const unknown = await importAssets(service, "missing-project", [wav], "import-unknown");
    expect(unknown.status).toBe(404);
  });

  it("fails with MEDIA_BINARY_MISSING when ffprobe is unavailable and changes nothing", async () => {
    const service = await start(
      createMediaProcessAdapters({ environment: { PATH: join(workspace, "empty") } }),
    );
    const project = await createProject(service);
    const wav = await writeMedia(MEDIA_FIXTURES.spokenAudio.name, MEDIA_FIXTURES.spokenAudio.bytes);

    const response = await importAssets(service, project.projectId, [wav], "import-no-ffprobe");

    expect(response.status).toBe(503);
    expect(errorOf(response)).toMatchObject({ code: MEDIA_PROCESS_ERROR_CODES.binaryMissing });
    expect(errorOf(response).message).toMatch(/ffprobe/);
    const snapshot = await loadProject(service, project.projectId);
    expect(snapshot.revision).toBe(0);
    expect(snapshot.assets).toEqual({});
  });

  it("keeps imported assets registered when an earlier edit is undone", async () => {
    const service = await start();
    const project = await createProject(service);
    const wav = await writeMedia(MEDIA_FIXTURES.spokenAudio.name, MEDIA_FIXTURES.spokenAudio.bytes);
    const client = createServiceClient({
      baseUrl: service.origin,
      sessionToken: service.sessionToken,
    });

    const edited = await client.applyCommand(project.projectId, {
      id: "command-aspect",
      idempotencyKey: "key-aspect",
      expectedRevision: 0,
      actor: "creator",
      command: {
        type: "set_aspect_ratio",
        variantId: project.activeVariantId,
        aspectRatio: "9:16",
      },
    });
    const imported = await client.importAssets(project.projectId, {
      sourceUris: [wav],
      idempotencyKey: "import-after-edit",
    });
    const assetId = imported.accepted[0]?.asset.id ?? "";
    const undone = await client.undo(project.projectId, {
      expectedRevision: imported.revision,
      idempotencyKey: "undo-aspect",
    });

    expect(edited.variants[project.activeVariantId]?.aspectRatio).toBe("9:16");
    expect(undone.variants[project.activeVariantId]?.aspectRatio).toBe("16:9");
    expect(Object.keys(undone.assets)).toEqual([assetId]);

    const withClip = await client.applyCommand(project.projectId, {
      id: "command-audio",
      idempotencyKey: "key-audio",
      expectedRevision: undone.revision,
      actor: "creator",
      command: {
        type: "add_clip",
        variantId: project.activeVariantId,
        trackId: "track-audio-1",
        clip: {
          id: "clip-audio",
          assetId,
          timelineStartUs: 0,
          timelineDurationUs: 250_000,
          sourceStartUs: 0,
          sourceDurationUs: 250_000,
          transform: null,
          gain: 1,
          generatedContent: null,
        },
      },
    });
    expect(withClip.assets[assetId]).toEqual(imported.accepted[0]?.asset);
  });
});
