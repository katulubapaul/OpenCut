import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
import { ProjectRepository, type SnapshotRecord } from "@opencut/project-store/repository";
import { ProjectSnapshotStore } from "@opencut/project-store/snapshots";
import { runInTransaction } from "@opencut/project-store/transaction";
import { projectSnapshotsEqual } from "@opencut/timeline-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ServiceError } from "../errors.js";
import { OutboxPublisher } from "../projects/event-publisher.js";
import { ProjectService } from "../projects/project-service.js";
import { writeProjectSnapshotFile } from "../projects/project-snapshots.js";
import { parseCheckpoint, rebuildCheckpoints, replayCommands } from "./command-replay.js";
import { RecoveryService } from "./recovery-service.js";
import { readPreviousSession, sessionMarkerPath, SessionMarkerWriter } from "./session-marker.js";
import { selectNewestValidSnapshot } from "./snapshot-selection.js";

let dataRoot: string;
let storage: ProjectStoreDatabase;
let publisher: OutboxPublisher;
let snapshots: ProjectSnapshotStore;
let projects: ProjectService;
let repository: ProjectRepository;
let idCounter = 0;
const services: RecoveryService[] = [];

const nextId = (): string => `id-${String(++idCounter).padStart(4, "0")}`;

function captionEnvelope(snapshot: ProjectSnapshotV1, clipId: string): CommandEnvelopeV1 {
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
  };
}

async function create(name = "Lesson"): Promise<ProjectSnapshotV1> {
  const result = await projects.createProject(
    { schemaVersion: CONTRACT_SCHEMA_VERSION, name, autosaveInactivityMs: 2_000 },
    nextId(),
  );
  return result.body.snapshot;
}

function apply(snapshot: ProjectSnapshotV1, clipId: string): ProjectSnapshotV1 {
  const envelope = captionEnvelope(snapshot, clipId);
  return projects.applyCommand(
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
      ? projects.undo(snapshot.projectId, body)
      : projects.redo(snapshot.projectId, body)
  ).body.snapshot;
}

async function save(snapshot: ProjectSnapshotV1): Promise<void> {
  await projects.save(snapshot.projectId, {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    expectedRevision: snapshot.revision,
    idempotencyKey: nextId(),
  });
}

/** Writes and records an autosave snapshot the way AutosaveService does. */
async function autosave(snapshot: ProjectSnapshotV1): Promise<SnapshotRecord> {
  const record = await writeProjectSnapshotFile(
    snapshots,
    snapshot,
    "autosave",
    nextId(),
    new Date(Date.now() + idCounter).toISOString(),
  );
  runInTransaction(storage.database, () => snapshots.record(record));
  return record;
}

async function corruptChecksum(record: SnapshotRecord): Promise<void> {
  const path = snapshots.filePath(record);
  const file = JSON.parse(await readFile(path, "utf8")) as { payload: { name: string } };
  file.payload.name = "Tampered";
  await writeFile(path, JSON.stringify(file));
}

function corruptHead(projectId: string): void {
  storage.database
    .prepare("UPDATE project_heads SET snapshot_json = ? WHERE project_id = ?")
    .run('{"damaged":true}', projectId);
}

function recoveryService(): RecoveryService {
  const service = new RecoveryService({ storage, publisher, snapshots, createId: nextId });
  services.push(service);
  return service;
}

/** Starts a session and abandons it without a clean shutdown, as a crash would. */
async function crashedSession(): Promise<void> {
  await recoveryService().start();
}

function recordEvents(projectId: string): WebSocketEventV1[] {
  const events: WebSocketEventV1[] = [];
  publisher.subscribe(projectId, {
    send: (json) => events.push(WebSocketEventV1Schema.parse(JSON.parse(json))),
  });
  return events;
}

function decision(decisionValue: "accept" | "dismiss", idempotencyKey = nextId()) {
  return { schemaVersion: CONTRACT_SCHEMA_VERSION, decision: decisionValue, idempotencyKey };
}

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), "opencut-recovery-"));
  storage = await openProjectStoreDatabase(dataRoot);
  publisher = new OutboxPublisher(storage.database);
  snapshots = new ProjectSnapshotStore(storage);
  projects = new ProjectService({ storage, publisher, snapshots, createId: nextId });
  repository = new ProjectRepository(storage.database);
});

afterEach(async () => {
  for (const service of services.splice(0)) await service.start();
  storage.database.close();
  await rm(dataRoot, { recursive: true, force: true });
});

describe("session marker", () => {
  it("records active and clean sessions and keeps unanswered offers", async () => {
    expect((await readPreviousSession(dataRoot)).outcome).toBe("none");

    const marker = new SessionMarkerWriter({ dataRoot, sessionId: "session-1" });
    await marker.start();
    expect((await readPreviousSession(dataRoot)).outcome).toBe("unclean");

    await marker.setPendingRecovery(["project-b", "project-a", "project-a"]);
    await marker.markClean();
    const previous = await readPreviousSession(dataRoot);
    expect(previous.outcome).toBe("clean");
    expect(previous.pendingRecoveryProjectIds).toEqual(["project-a", "project-b"]);
  });

  it("treats an unreadable marker as an unexpected exit and ignores temporary files", async () => {
    await writeFile(join(dataRoot, ".session.json.leftover.tmp"), '{"state":"clean"}');
    expect((await readPreviousSession(dataRoot)).outcome).toBe("none");

    await writeFile(sessionMarkerPath(dataRoot), '{"format":"opencut.session-marker"');
    expect((await readPreviousSession(dataRoot)).outcome).toBe("unclean");
  });
});

describe("newest valid snapshot selection", () => {
  it("walks backward past corrupt, tampered, and missing snapshot files", async () => {
    let head = apply(await create(), "a");
    await save(head);
    head = apply(head, "b");
    const tampered = await autosave(head);
    head = apply(head, "c");
    const missing = await autosave(head);
    head = apply(head, "d");
    const garbled = await autosave(head);

    await writeFile(snapshots.filePath(garbled), "not json");
    await corruptChecksum(tampered);
    await rm(snapshots.filePath(missing));

    const selection = await selectNewestValidSnapshot(snapshots, head.projectId, {
      maxRevision: head.revision,
    });
    expect(selection.selected?.record.kind).toBe("explicit");
    expect(selection.selected?.snapshot.revision).toBe(1);
    expect(selection.skipped.map(({ record, reason }) => [record.revision, reason])).toEqual([
      [4, "INVALID_JSON"],
      [3, "FILE_MISSING"],
      [2, "CHECKSUM_MISMATCH"],
    ]);
  });
});

describe("command replay", () => {
  it("rebuilds the committed head and its undo checkpoints from a snapshot", async () => {
    let head = apply(await create(), "a");
    head = apply(head, "b");
    await save(head);
    head = apply(head, "c");
    head = history(head, "undo");
    head = apply(head, "d");
    head = history(head, "undo");
    head = history(head, "redo");
    head = apply(head, "e");

    const selection = await selectNewestValidSnapshot(snapshots, head.projectId, {
      maxRevision: head.revision,
    });
    const base = selection.selected?.snapshot;
    if (base === undefined) throw new Error("No snapshot selected");
    const checkpointJson = repository.listHistoryCheckpoints(head.projectId);

    const rebuilt = rebuildCheckpoints(base, parseCheckpoint(checkpointJson[0]));
    expect(rebuilt.undoHistory).toBe("full");
    const replay = replayCommands(rebuilt.state, repository.listCommands(head.projectId));

    expect(replay.stoppedAt).toBeNull();
    expect(replay.replayedCount).toBe(head.revision - base.revision);
    expect(replay.state.snapshot).toEqual(head);
    const stored = checkpointJson.map((json) => parseCheckpoint(json));
    expect(replay.state.checkpoints).toHaveLength(stored.length);
    replay.state.checkpoints.forEach((checkpoint, index) => {
      const expected = stored[index];
      if (expected === null || expected === undefined) throw new Error("Missing checkpoint");
      expect(projectSnapshotsEqual(checkpoint, expected)).toBe(true);
    });
  });

  it("stops at a damaged log entry and keeps the state before it", async () => {
    const created = await create();
    let head = apply(created, "a");
    head = apply(head, "b");
    apply(head, "c");
    storage.database
      .prepare(
        "UPDATE project_commands SET envelope_json = '{}' WHERE project_id = ? AND revision = 2",
      )
      .run(created.projectId);

    const base = rebuildCheckpoints(created, created);
    const replay = replayCommands(base.state, repository.listCommands(created.projectId));
    expect(replay.stoppedAt).toEqual({ revision: 2, reason: "INVALID_ENVELOPE" });
    expect(replay.state.snapshot.revision).toBe(1);
    expect(replay.replayedCount).toBe(1);
  });

  it("restarts the undo stack when the starting state is unavailable", async () => {
    let head = apply(await create(), "a");
    head = apply(head, "b");
    const base = head;
    head = apply(head, "c");

    const rebuilt = rebuildCheckpoints(base, null);
    expect(rebuilt.undoHistory).toBe("limited");
    expect(rebuilt.cursorOffset).toBe(2);
    const replay = replayCommands(rebuilt.state, repository.listCommands(head.projectId), {
      cursorOffset: rebuilt.cursorOffset,
    });
    expect(replay.stoppedAt).toBeNull();
    expect(projectSnapshotsEqual(replay.state.snapshot, head)).toBe(true);
    expect(replay.state.snapshot.history.entries).toHaveLength(1);
  });
});

describe("recovery service", () => {
  it("makes no offers after a clean shutdown and marks the session clean on close", async () => {
    const head = apply(await create(), "a");
    const first = recoveryService();
    await first.start();
    expect(first.getState()).toMatchObject({ status: "ready", previousSession: "none" });
    await first.close();

    const second = recoveryService();
    await second.start();
    expect(second.getState()).toEqual({ status: "ready", previousSession: "clean", offers: [] });
    expect(projects.loadProject(head.projectId)).toEqual(head);
  });

  it("offers the intact head for review after an unexpected exit and pins it on accept", async () => {
    let head = apply(await create("Fractions"), "a");
    await autosave(head);
    head = apply(head, "b");
    head = apply(head, "c");
    await crashedSession();

    const service = recoveryService();
    await service.start();
    const state = service.getState();
    expect(state.previousSession).toBe("unclean");
    expect(state.offers).toHaveLength(1);
    const offer = state.offers[0];
    expect(offer).toMatchObject({
      projectId: head.projectId,
      kind: "review",
      committedRevision: 3,
      recoveredRevision: 3,
      baseSource: "autosave",
      editsAfterSnapshot: 2,
      canAccept: true,
    });
    expect(offer?.message).toContain("kept every committed edit, up to revision 3");
    expect(offer?.message).toContain("2 later edits were recovered from the edit log");

    const events = recordEvents(head.projectId);
    const body = decision("accept", "accept-key");
    const result = await service.decide(head.projectId, body);
    expect(result.body).toMatchObject({ decision: "accepted", revision: 3 });
    expect(snapshots.repository.findLatestForRevision(head.projectId, 3)).toBeDefined();
    expect(service.getState().offers).toEqual([]);
    expect(events.map((event) => event.type)).toEqual(["project.recovery_changed"]);
    expect(projects.loadProject(head.projectId)).toEqual(head);

    const retry = await service.decide(head.projectId, body);
    expect(retry).toMatchObject({ replayed: true, body: result.body });
    await expect(service.decide(head.projectId, decision("dismiss"))).rejects.toMatchObject({
      status: 404,
      code: "RECOVERY_OFFER_NOT_FOUND",
    });
  });

  it("reports unreadable autosaves in plain language", async () => {
    let head = apply(await create("Geometry"), "a");
    await save(head);
    head = apply(head, "b");
    const broken = await autosave(head);
    await writeFile(snapshots.filePath(broken), "{}");
    await crashedSession();

    const service = recoveryService();
    await service.start();
    const offer = service.getState().offers[0];
    expect(offer?.snapshot?.revision).toBe(1);
    expect(offer?.unreadableSnapshots).toEqual([
      expect.objectContaining({ revision: 2, reason: "INVALID_FORMAT" }),
    ]);
    expect(offer?.message).toContain("1 newer autosave could not be read and was skipped");
  });

  it("restores an unreadable head from the newest valid snapshot and the edit log", async () => {
    let head = apply(await create("Algebra"), "a");
    const beforeB = head;
    head = apply(head, "b");
    await autosave(head);
    head = apply(head, "c");
    const corrupt = await autosave(head);
    head = apply(head, "d");
    await corruptChecksum(corrupt);
    corruptHead(head.projectId);
    await crashedSession();

    expect(() => projects.loadProject(head.projectId)).toThrow(ServiceError);

    const service = recoveryService();
    await service.start();
    const offer = service.getState().offers[0];
    expect(offer).toMatchObject({
      kind: "restore",
      recoveredRevision: 4,
      baseSource: "autosave",
      editsAfterSnapshot: 2,
      undoHistory: "full",
      lostRevisions: null,
      canAccept: true,
    });
    expect(offer?.message).toContain("can be restored to revision 4");
    expect(offer?.message).toContain("revision 2 is the last valid saved state");
    // Nothing is written until the Creator accepts.
    expect(() => projects.loadProject(head.projectId)).toThrow(ServiceError);

    const result = await service.decide(head.projectId, decision("accept"));
    expect(result.body).toMatchObject({ decision: "accepted", revision: 4 });
    const restored = projects.loadProject(head.projectId);
    expect(restored).toEqual(head);

    // Rebuilt checkpoints keep undo working past the snapshot.
    let undone = history(restored, "undo");
    undone = history(undone, "undo");
    undone = history(undone, "undo");
    expect(projectSnapshotsEqual(undone, beforeB)).toBe(true);
  });

  it("dismissing a restore leaves the project unchanged", async () => {
    let head = apply(await create("Physics"), "a");
    await autosave(head);
    head = apply(head, "b");
    corruptHead(head.projectId);
    const damaged = repository.getProjectHead(head.projectId)?.snapshotJson;
    await crashedSession();

    const service = recoveryService();
    await service.start();
    const result = await service.decide(head.projectId, decision("dismiss"));
    expect(result.body.decision).toBe("dismissed");
    expect(result.body.message).toContain("still cannot be opened");
    expect(repository.getProjectHead(head.projectId)?.snapshotJson).toBe(damaged);
  });

  it("keeps an unanswered offer across a later clean restart", async () => {
    const head = apply(await create("Biology"), "a");
    await crashedSession();

    const second = recoveryService();
    await second.start();
    expect(second.getState().offers).toHaveLength(1);
    await second.close();

    const third = recoveryService();
    await third.start();
    expect(third.getState().previousSession).toBe("clean");
    expect(third.getState().offers.map((offer) => offer.projectId)).toEqual([head.projectId]);
    await third.decide(head.projectId, decision("dismiss"));
    await third.close();

    const fourth = recoveryService();
    await fourth.start();
    expect(fourth.getState().offers).toEqual([]);
  });

  it("does not offer recovery for projects in the trash", async () => {
    const trashed = apply(await create("Trashed"), "a");
    const kept = apply(await create("Kept"), "a");
    await crashedSession();

    const service = recoveryService();
    await service.start();
    expect(service.getState().offers).toHaveLength(2);

    // Moved to the trash after the offer was made: the offer is hidden and cannot be used.
    projects.trashProject(trashed.projectId);
    expect(service.getState().offers.map((offer) => offer.projectId)).toEqual([kept.projectId]);
    await expect(service.decide(trashed.projectId, decision("accept"))).rejects.toMatchObject({
      status: 404,
    });

    // Trashed before the next start: it is not examined at all.
    await crashedSession();
    const next = recoveryService();
    await next.start();
    expect(next.getState().offers.map((offer) => offer.projectId)).toEqual([kept.projectId]);
  });
});
