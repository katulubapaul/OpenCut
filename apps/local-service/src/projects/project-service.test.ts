import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  CONTRACT_SCHEMA_VERSION,
  WebSocketEventV1Schema,
  type CommandEnvelopeV1,
  type ProjectSnapshotV1,
  type WebSocketEventV1,
} from "@opencut/contracts";
import {
  openProjectStoreDatabase,
  type ProjectStoreDatabase,
} from "@opencut/project-store/database";
import { getProjectDirectoryPaths } from "@opencut/project-store/paths";
import { ProjectRepository } from "@opencut/project-store/repository";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ServiceError } from "../errors.js";
import { OutboxPublisher } from "./event-publisher.js";
import { coverAssetOf, ProjectService } from "./project-service.js";

let dataRoot: string;
let storage: ProjectStoreDatabase;
let publisher: OutboxPublisher;
let service: ProjectService;
let idCounter = 0;

const nextId = (): string => `id-${String(++idCounter).padStart(4, "0")}`;

function captionEnvelope(
  snapshot: ProjectSnapshotV1,
  clipId: string,
  overrides: Partial<CommandEnvelopeV1> = {},
): CommandEnvelopeV1 {
  return {
    id: `command-${clipId}`,
    idempotencyKey: `key-${clipId}`,
    expectedRevision: snapshot.revision,
    actor: "creator",
    command: {
      type: "add_clip",
      variantId: snapshot.activeVariantId,
      trackId: "track-caption-1",
      clip: {
        id: clipId,
        assetId: null,
        timelineStartUs: 0,
        timelineDurationUs: 1_000_000,
        sourceStartUs: 0,
        sourceDurationUs: 1_000_000,
        transform: null,
        gain: null,
        generatedContent: {
          type: "caption",
          text: `Caption ${clipId}`,
          style: {
            fontFamily: "Inter",
            fontSizePx: 48,
            color: "#ffffff",
            backgroundColor: null,
            align: "center",
          },
        },
      },
    },
    ...overrides,
  };
}

function captionIds(snapshot: ProjectSnapshotV1): string[] {
  const variant = snapshot.variants[snapshot.activeVariantId];
  return (
    variant?.tracks.find((track) => track.id === "track-caption-1")?.clips.map((c) => c.id) ?? []
  );
}

async function create(name = "Lesson"): Promise<ProjectSnapshotV1> {
  const result = await service.createProject(
    { schemaVersion: CONTRACT_SCHEMA_VERSION, name, autosaveInactivityMs: 2_000 },
    `create-${name}-${nextId()}`,
  );
  return result.body.snapshot;
}

function apply(snapshot: ProjectSnapshotV1, clipId: string): ProjectSnapshotV1 {
  const envelope = captionEnvelope(snapshot, clipId);
  return service.applyCommand(
    snapshot.projectId,
    { schemaVersion: CONTRACT_SCHEMA_VERSION, envelope },
    envelope.idempotencyKey,
  ).body.snapshot;
}

function history(snapshot: ProjectSnapshotV1, action: "undo" | "redo"): ProjectSnapshotV1 {
  const body = {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    expectedRevision: snapshot.revision,
    idempotencyKey: nextId(),
  };
  return (
    action === "undo"
      ? service.undo(snapshot.projectId, body)
      : service.redo(snapshot.projectId, body)
  ).body.snapshot;
}

function recordEvents(projectId: string): WebSocketEventV1[] {
  const events: WebSocketEventV1[] = [];
  publisher.subscribe(projectId, {
    send: (json) => events.push(WebSocketEventV1Schema.parse(JSON.parse(json))),
  });
  return events;
}

function errorOf(work: () => unknown): ServiceError {
  try {
    work();
  } catch (error) {
    if (error instanceof ServiceError) return error;
    throw error;
  }
  throw new Error("Expected a ServiceError");
}

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), "opencut-project-service-"));
  storage = await openProjectStoreDatabase(dataRoot);
  publisher = new OutboxPublisher(storage.database);
  service = new ProjectService({ storage, publisher, createId: nextId });
});

afterEach(async () => {
  storage.database.close();
  await rm(dataRoot, { recursive: true, force: true });
});

describe("project creation and loading", () => {
  it("initializes an empty Timeline, persists settings, and creates project directories", async () => {
    const snapshot = await create("Lesson One");

    expect(snapshot).toMatchObject({
      revision: 0,
      name: "Lesson One",
      settings: { autosaveInactivityMs: 2_000, previewQuality: "full" },
      assets: {},
      history: { cursor: 0, entries: [] },
    });
    const variant = snapshot.variants[snapshot.activeVariantId];
    expect(variant?.durationUs).toBe(0);
    expect(variant?.tracks.map((track) => track.kind)).toEqual([
      "video",
      "audio",
      "caption",
      "graphic",
    ]);
    expect(variant?.tracks.every((track) => track.clips.length === 0)).toBe(true);

    expect(service.loadProject(snapshot.projectId)).toEqual(snapshot);
    expect(service.listProjects()).toEqual([
      expect.objectContaining({
        projectId: snapshot.projectId,
        name: "Lesson One",
        revision: 0,
        assetCount: 0,
        durationUs: 0,
        coverAssetId: null,
      }),
    ]);
    const directories = getProjectDirectoryPaths(storage.paths, snapshot.projectId);
    expect((await stat(directories.snapshotRoot)).isDirectory()).toBe(true);
  });

  it("replays project creation for a retried key instead of creating a second project", async () => {
    const body = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      name: "Retry",
      autosaveInactivityMs: 1_000,
    } as const;
    const first = await service.createProject(body, "create-key");
    const retry = await service.createProject(body, "create-key");

    expect(retry.replayed).toBe(true);
    expect(retry.status).toBe(201);
    expect(retry.body).toEqual(first.body);
    expect(service.listProjects()).toHaveLength(1);

    await expect(
      service.createProject({ ...body, name: "Other" }, "create-key"),
    ).rejects.toMatchObject({
      status: 409,
      code: "IDEMPOTENCY_KEY_CONFLICT",
    });
  });

  it("reports unknown and malformed project identifiers", () => {
    expect(errorOf(() => service.loadProject("missing"))).toMatchObject({
      status: 404,
      code: "PROJECT_NOT_FOUND",
    });
    expect(errorOf(() => service.loadProject("../escape"))).toMatchObject({
      status: 400,
      code: "INVALID_PROJECT_ID",
    });
  });
});

describe("commands", () => {
  it("commits the command, revision, history checkpoint, and outbox events together", async () => {
    const created = await create();
    const events = recordEvents(created.projectId);

    const next = apply(created, "caption-a");

    expect(next.revision).toBe(1);
    expect(next.history.cursor).toBe(1);
    expect(captionIds(next)).toEqual(["caption-a"]);
    expect(service.loadProject(created.projectId)).toEqual(next);

    const repository = new ProjectRepository(storage.database);
    expect(
      repository.listCommands(created.projectId).map((row) => [row.revision, row.operation]),
    ).toEqual([
      [0, "create"],
      [1, "command"],
    ]);
    expect(repository.listHistoryCheckpoints(created.projectId)).toHaveLength(2);

    expect(events.map((event) => event.type)).toEqual([
      "project.revision_changed",
      "preview.invalidated",
    ]);
    expect(events[0]).toMatchObject({
      projectId: created.projectId,
      payload: { revision: 1, commandId: "command-caption-a" },
    });
    expect(events[1]).toMatchObject({
      payload: { variantId: created.activeVariantId, reasons: ["captions"] },
    });
  });

  it("delivers outbox events only after the transaction commits", async () => {
    const created = await create();
    // A second connection sees only committed data.
    const observer = new DatabaseSync(storage.paths.databaseFile, { readOnly: true });
    const observed: { inTransaction: boolean; committedRevision: number }[] = [];
    publisher.subscribe(created.projectId, {
      send: () => {
        const row = observer
          .prepare("SELECT revision FROM project_heads WHERE project_id = ?")
          .get(created.projectId) as { revision: number };
        observed.push({
          inTransaction: storage.database.isTransaction,
          committedRevision: row.revision,
        });
      },
    });

    apply(created, "caption-a");
    observer.close();

    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every((entry) => !entry.inTransaction && entry.committedRevision === 1)).toBe(
      true,
    );
  });

  it("rejects stale revisions without changing state or publishing events", async () => {
    const created = await create();
    const edited = apply(created, "caption-a");
    const events = recordEvents(created.projectId);

    const stale = captionEnvelope(created, "caption-b");
    const error = errorOf(() =>
      service.applyCommand(
        created.projectId,
        { schemaVersion: CONTRACT_SCHEMA_VERSION, envelope: stale },
        stale.idempotencyKey,
      ),
    );

    expect(error).toMatchObject({ status: 409, code: "REVISION_CONFLICT", currentRevision: 1 });
    expect(service.loadProject(created.projectId)).toEqual(edited);
    expect(events).toEqual([]);
  });

  it("returns the original response for a retried command without a second mutation", async () => {
    const created = await create();
    const envelope = captionEnvelope(created, "caption-a");
    const body = { schemaVersion: CONTRACT_SCHEMA_VERSION, envelope } as const;

    const first = service.applyCommand(created.projectId, body, envelope.idempotencyKey);
    const events = recordEvents(created.projectId);
    const retry = service.applyCommand(created.projectId, body, envelope.idempotencyKey);

    expect(retry).toEqual({ ...first, replayed: true });
    expect(service.loadProject(created.projectId).revision).toBe(1);
    expect(new ProjectRepository(storage.database).listCommands(created.projectId)).toHaveLength(2);
    expect(events).toEqual([]);
  });

  it("maps invalid edits to domain error codes", async () => {
    const created = await create();
    const envelope = captionEnvelope(created, "caption-a");
    const command = {
      ...envelope.command,
      trackId: "track-video-1",
    } as CommandEnvelopeV1["command"];
    const error = errorOf(() =>
      service.applyCommand(
        created.projectId,
        { schemaVersion: CONTRACT_SCHEMA_VERSION, envelope: { ...envelope, command } },
        envelope.idempotencyKey,
      ),
    );
    expect(error).toMatchObject({ status: 422, code: "INVALID_EDIT_COMMAND", currentRevision: 0 });
  });
});

describe("undo, redo, and save", () => {
  it("restores Edit History states as new revisions and truncates redo after a new edit", async () => {
    const created = await create();
    const one = apply(created, "caption-a");
    const two = apply(one, "caption-b");

    const undone = history(two, "undo");
    expect(undone.revision).toBe(3);
    expect(undone.history.cursor).toBe(1);
    expect(captionIds(undone)).toEqual(["caption-a"]);

    const undoneTwice = history(undone, "undo");
    expect(captionIds(undoneTwice)).toEqual([]);
    expect(undoneTwice.variants).toEqual(created.variants);

    const redone = history(undoneTwice, "redo");
    expect(redone.revision).toBe(5);
    expect(captionIds(redone)).toEqual(["caption-a"]);

    const branched = apply(redone, "caption-c");
    expect(branched.history.entries.map((entry) => entry.envelope.id)).toEqual([
      "command-caption-a",
      "command-caption-c",
    ]);
    expect(errorOf(() => history(branched, "redo"))).toMatchObject({
      status: 409,
      code: "NOTHING_TO_REDO",
    });
    expect(
      new ProjectRepository(storage.database).listHistoryCheckpoints(created.projectId),
    ).toHaveLength(3);
  });

  it("rejects undo with nothing to undo and with a stale revision", async () => {
    const created = await create();
    expect(errorOf(() => history(created, "undo"))).toMatchObject({
      status: 409,
      code: "NOTHING_TO_UNDO",
    });

    apply(created, "caption-a");
    expect(errorOf(() => history(created, "undo"))).toMatchObject({
      status: 409,
      code: "REVISION_CONFLICT",
      currentRevision: 1,
    });
  });

  it("confirms explicit saves of the current revision", async () => {
    const created = await create();
    const edited = apply(created, "caption-a");

    const saved = await service.save(created.projectId, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      expectedRevision: edited.revision,
      idempotencyKey: "save-1",
    });
    expect(saved.body).toEqual({ revision: 1, savedAt: expect.any(String) });
    expect(new ProjectRepository(storage.database).getProjectHead(created.projectId)).toMatchObject(
      {
        savedRevision: 1,
        savedAt: saved.body.savedAt,
      },
    );

    await expect(
      service.save(created.projectId, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        expectedRevision: 0,
        idempotencyKey: "save-2",
      }),
    ).rejects.toMatchObject({ status: 409, code: "REVISION_CONFLICT" });
  });
});

describe("variants", () => {
  function command(
    snapshot: ProjectSnapshotV1,
    edit: CommandEnvelopeV1["command"],
  ): ProjectSnapshotV1 {
    const key = nextId();
    return service.applyCommand(
      snapshot.projectId,
      {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        envelope: {
          id: key,
          idempotencyKey: key,
          expectedRevision: snapshot.revision,
          actor: "creator",
          command: edit,
        },
      },
      key,
    ).body.snapshot;
  }

  it("keeps the original version after a conversion, through edits, undo, and reload", async () => {
    const created = await create();
    const mainId = created.activeVariantId;
    const withCaption = apply(created, "caption-1");
    const converted = command(withCaption, {
      type: "create_variant",
      sourceVariantId: mainId,
      variantId: "vertical",
      aspectRatio: "9:16",
      name: "TikTok",
    });
    expect(converted.activeVariantId).toBe("vertical");
    const edited = command(converted, {
      type: "delete_clip",
      variantId: "vertical",
      trackId: "track-caption-1",
      clipId: "caption-1",
    });
    const switched = command(edited, { type: "select_variant", variantId: mainId });
    const reloaded = service.loadProject(created.projectId);
    expect(reloaded).toEqual(switched);
    expect(reloaded.activeVariantId).toBe(mainId);
    expect(reloaded.variants[mainId]).toEqual(withCaption.variants[mainId]);
    expect(reloaded.variants["vertical"]?.name).toBe("TikTok");
    expect(
      reloaded.variants["vertical"]?.tracks.find((track) => track.id === "track-caption-1")?.clips,
    ).toEqual([]);

    const undone = history(history(switched, "undo"), "undo");
    expect(undone.activeVariantId).toBe("vertical");
    expect(undone.variants["vertical"]).toEqual(converted.variants["vertical"]);
    expect(undone.variants[mainId]).toEqual(withCaption.variants[mainId]);
  });
});

describe("project list cover", () => {
  it("uses the first picture on the video track, then the first picture asset", () => {
    const builder = new ProjectBuilder("cover");
    builder.withAsset(MEDIA_FIXTURES.spokenAudio, { id: "voice" });
    builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "title-card" });
    builder.withAsset(MEDIA_FIXTURES.tiktokImage, { id: "slides" });
    builder.withTrack("video", { id: "v1" });
    builder.withTrack("audio", { id: "a1" });
    builder.withClip("a1", "voice", { id: "audio-first", timelineStartUs: 0 });
    builder.withClip("v1", "slides", { id: "late", timelineStartUs: 2_000_000 });
    builder.withClip("v1", "title-card", { id: "early", timelineStartUs: 0 });
    // The earliest clip on the video track wins, not the first asset or an audio clip.
    expect(coverAssetOf(builder.build())).toBe("title-card");

    const unused = new ProjectBuilder("unused");
    unused.withAsset(MEDIA_FIXTURES.spokenAudio, { id: "voice" });
    unused.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "picture" });
    expect(coverAssetOf(unused.build())).toBe("picture");

    const audioOnly = new ProjectBuilder("audio");
    audioOnly.withAsset(MEDIA_FIXTURES.spokenAudio, { id: "voice" });
    expect(coverAssetOf(audioOnly.build())).toBeNull();
  });
});

describe("project trash", () => {
  async function asyncErrorOf(work: () => Promise<unknown>): Promise<ServiceError> {
    try {
      await work();
    } catch (error) {
      if (error instanceof ServiceError) return error;
      throw error;
    }
    throw new Error("Expected a ServiceError");
  }

  it("moves a project to the trash and back, repeating safely", async () => {
    const kept = await create("Kept");
    const trashed = apply(await create("Trashed"), "caption-a");

    service.trashProject(trashed.projectId);
    service.trashProject(trashed.projectId);

    expect(service.listProjects().map((item) => item.name)).toEqual(["Kept"]);
    const trash = await service.listTrash();
    expect(trash).toEqual([
      expect.objectContaining({ projectId: trashed.projectId, name: "Trashed", exportCount: 0 }),
    ]);
    // A trashed project cannot be opened or changed.
    expect(errorOf(() => service.loadProject(trashed.projectId)).status).toBe(404);
    expect(errorOf(() => apply(trashed, "caption-b")).status).toBe(404);
    expect(service.projectExists(trashed.projectId)).toBe(false);

    const restored = service.restoreProject(trashed.projectId);
    expect(restored).toMatchObject({ projectId: trashed.projectId, revision: trashed.revision });
    expect(service.restoreProject(trashed.projectId).projectId).toBe(trashed.projectId);
    expect(await service.listTrash()).toEqual([]);
    expect(service.loadProject(trashed.projectId).revision).toBe(trashed.revision);
    expect(service.listProjects()).toHaveLength(2);
    expect(service.loadProject(kept.projectId).name).toBe("Kept");
  });

  it("refuses to trash a project while its work is running", async () => {
    const snapshot = await create();
    storage.database
      .prepare(
        `INSERT INTO render_jobs (job_id, project_id, status, job_json, graph_json, created_at, updated_at)
         VALUES ('render-1', ?, 'queued', '{}', '{}', ?, ?)`,
      )
      .run(snapshot.projectId, "2025-01-01T00:00:00.000Z", "2025-01-01T00:00:00.000Z");

    const error = errorOf(() => service.trashProject(snapshot.projectId));
    expect(error).toMatchObject({ status: 409, code: "PROJECT_BUSY" });
    expect(service.listProjects()).toHaveLength(1);

    storage.database.prepare(`UPDATE render_jobs SET status = 'completed'`).run();
    service.trashProject(snapshot.projectId);
    expect(service.listProjects()).toEqual([]);
  });

  it("deletes only trashed projects, with OpenCut's folder for them", async () => {
    const kept = await create("Kept");
    const doomed = await create("Doomed");
    const doomedPaths = getProjectDirectoryPaths(storage.paths, doomed.projectId);
    const keptPaths = getProjectDirectoryPaths(storage.paths, kept.projectId);
    await mkdir(doomedPaths.renderOutputRoot, { recursive: true });
    await writeFile(join(doomedPaths.renderOutputRoot, "lesson.mp4"), "video");
    // A media file outside OpenCut's project folders, standing in for an imported source.
    const source = join(dataRoot, "lesson-source.mp4");
    await writeFile(source, "source");

    const notTrashed = await asyncErrorOf(() => service.deleteProjectPermanently(doomed.projectId));
    expect(notTrashed).toMatchObject({ status: 409, code: "PROJECT_BUSY" });

    service.trashProject(doomed.projectId);
    expect((await service.listTrash())[0]?.exportCount).toBe(1);
    await service.deleteProjectPermanently(doomed.projectId);

    expect(await service.listTrash()).toEqual([]);
    await expect(stat(doomedPaths.projectRoot)).rejects.toMatchObject({ code: "ENOENT" });
    expect((await stat(keptPaths.projectRoot)).isDirectory()).toBe(true);
    expect((await stat(source)).isFile()).toBe(true);
    expect(service.listProjects().map((item) => item.name)).toEqual(["Kept"]);

    const gone = await asyncErrorOf(() => service.deleteProjectPermanently(doomed.projectId));
    expect(gone.status).toBe(404);
    expect(errorOf(() => service.restoreProject(doomed.projectId)).status).toBe(404);
  });
});
