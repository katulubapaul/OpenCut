import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { openProjectStoreDatabase, type ProjectStoreDatabase } from "./database.js";
import {
  OutboxRepository,
  ProjectRepository,
  StaleProjectHeadError,
} from "./project-repository.js";
import { NestedTransactionError, runInTransaction } from "./transaction.js";

let dataRoot: string;
let store: ProjectStoreDatabase;
let projects: ProjectRepository;
let outbox: OutboxRepository;

const T0 = "2025-01-01T00:00:00.000Z";
const T1 = "2025-01-01T00:00:01.000Z";
const T2 = "2025-01-01T00:00:02.000Z";

function insertProject(projectId = "project-1"): void {
  projects.insertProject({
    projectId,
    schemaVersion: 1,
    name: "Lesson",
    settingsJson: JSON.stringify({ autosaveInactivityMs: 1000, previewQuality: "full" }),
    revision: 0,
    snapshotJson: JSON.stringify({ projectId, revision: 0 }),
    createdAt: T0,
  });
}

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), "opencut-repository-"));
  store = await openProjectStoreDatabase(dataRoot);
  projects = new ProjectRepository(store.database);
  outbox = new OutboxRepository(store.database);
});

afterEach(async () => {
  if (store.database.isOpen) store.database.close();
  await rm(dataRoot, { recursive: true, force: true });
});

describe("ProjectRepository", () => {
  it("stores, lists, and compare-and-set updates project heads", () => {
    insertProject();

    expect(projects.listProjects()).toEqual([
      { projectId: "project-1", name: "Lesson", revision: 0, updatedAt: T0 },
    ]);

    projects.updateProjectHead({
      projectId: "project-1",
      previousRevision: 0,
      revision: 1,
      snapshotJson: JSON.stringify({ revision: 1 }),
      updatedAt: T1,
    });

    expect(projects.getProjectHead("project-1")).toMatchObject({
      revision: 1,
      snapshotJson: JSON.stringify({ revision: 1 }),
      savedRevision: null,
      savedAt: null,
      createdAt: T0,
      updatedAt: T1,
    });

    expect(() =>
      projects.updateProjectHead({
        projectId: "project-1",
        previousRevision: 0,
        revision: 2,
        snapshotJson: "{}",
        updatedAt: T2,
      }),
    ).toThrow(StaleProjectHeadError);
    expect(projects.getProjectHead("missing")).toBeUndefined();
  });

  it("records explicit saves only for the current revision", () => {
    insertProject();
    projects.markSaved("project-1", 0, T1);
    expect(projects.getProjectHead("project-1")).toMatchObject({ savedRevision: 0, savedAt: T1 });
    expect(() => projects.markSaved("project-1", 5, T2)).toThrow(StaleProjectHeadError);
  });

  it("keeps the command log and truncates the redo branch of history checkpoints", () => {
    insertProject();
    for (const position of [0, 1, 2]) {
      projects.insertHistoryCheckpoint("project-1", position, JSON.stringify({ position }));
    }
    projects.appendCommand({
      projectId: "project-1",
      revision: 1,
      operation: "command",
      operationId: "command-1",
      envelopeJson: JSON.stringify({ id: "command-1" }),
      historyCursor: 1,
      createdAt: T1,
    });

    projects.truncateHistoryCheckpointsAfter("project-1", 0);
    projects.insertHistoryCheckpoint("project-1", 1, JSON.stringify({ position: "new" }));

    expect(projects.listHistoryCheckpoints("project-1")).toEqual([
      JSON.stringify({ position: 0 }),
      JSON.stringify({ position: "new" }),
    ]);
    expect(projects.listCommands("project-1")).toEqual([
      expect.objectContaining({ revision: 1, operation: "command", operationId: "command-1" }),
    ]);
  });

  it("stores, finds, and prunes idempotency records", () => {
    const record = {
      scope: "project:p1",
      idempotencyKey: "key-1",
      requestFingerprint: "abc",
      responseStatus: 200,
      responseJson: JSON.stringify({ ok: true }),
      createdAt: T0,
    };
    projects.insertIdempotencyRecord(record);

    expect(projects.getIdempotencyRecord("project:p1", "key-1")).toEqual(record);
    expect(projects.getIdempotencyRecord("project:p2", "key-1")).toBeUndefined();
    expect(() => projects.insertIdempotencyRecord(record)).toThrow();
    expect(projects.pruneIdempotencyRecords(T1)).toBe(1);
    expect(projects.getIdempotencyRecord("project:p1", "key-1")).toBeUndefined();
  });
});

describe("ProjectRepository trash", () => {
  it("hides trashed projects from the list and from getProjectHead until restored", () => {
    insertProject("project-1");
    insertProject("project-2");

    expect(projects.trashProject("project-1", T1)).toBe(true);
    expect(projects.trashProject("project-1", T2)).toBe(false);

    expect(projects.listProjects().map((item) => item.projectId)).toEqual(["project-2"]);
    expect(projects.getProjectHead("project-1")).toBeUndefined();
    expect(projects.getTrashedProjectHead("project-1")).toMatchObject({ revision: 0 });
    expect(projects.getTrashedProjectHead("project-2")).toBeUndefined();
    expect(projects.listTrashedProjects()).toEqual([
      { projectId: "project-1", name: "Lesson", revision: 0, updatedAt: T0, trashedAt: T1 },
    ]);

    expect(projects.restoreProject("project-1", T2)).toBe(true);
    expect(projects.restoreProject("project-1", T2)).toBe(false);
    expect(projects.listTrashedProjects()).toEqual([]);
    expect(projects.getProjectHead("project-1")).toMatchObject({ updatedAt: T2 });
  });

  it("deletes only trashed projects, with their history and undelivered events", () => {
    insertProject("project-1");
    insertProject("project-2");
    projects.insertHistoryCheckpoint("project-1", 0, "{}");
    outbox.append("project-1", "{}", T0);
    outbox.append("project-2", "{}", T0);

    expect(projects.deleteTrashedProject("project-1")).toBe(false);
    expect(projects.getProjectHead("project-1")).toBeDefined();

    projects.trashProject("project-1", T1);
    expect(projects.deleteTrashedProject("project-1")).toBe(true);

    expect(projects.getTrashedProjectHead("project-1")).toBeUndefined();
    expect(projects.listHistoryCheckpoints("project-1")).toEqual([]);
    expect(outbox.listUnpublished(10).map((event) => event.projectId)).toEqual(["project-2"]);
    expect(projects.getProjectHead("project-2")).toBeDefined();
  });

  it("counts a project's queued and running work", () => {
    insertProject("project-1");
    expect(projects.activeWorkCount("project-1")).toBe(0);
    store.database
      .prepare(
        `INSERT INTO render_jobs (job_id, project_id, status, job_json, graph_json, created_at, updated_at)
         VALUES ('render-1', 'project-1', 'rendering', '{}', '{}', ?, ?)`,
      )
      .run(T0, T0);
    expect(projects.activeWorkCount("project-1")).toBe(1);
  });
});

describe("OutboxRepository", () => {
  it("lists unpublished events in commit order and prunes published ones", () => {
    const first = outbox.append("p1", JSON.stringify({ n: 1 }), T0);
    const second = outbox.append("p2", JSON.stringify({ n: 2 }), T0);

    expect(outbox.listUnpublished(10).map((event) => event.sequence)).toEqual([first, second]);

    outbox.markPublished(first, T1);
    expect(outbox.listUnpublished(10).map((event) => event.sequence)).toEqual([second]);
    expect(outbox.prunePublished(T2)).toBe(1);
    expect(outbox.prunePublished(T2)).toBe(0);
  });
});

describe("runInTransaction", () => {
  it("commits a project, its command, and its outbox event together", () => {
    runInTransaction(store.database, () => {
      insertProject();
      outbox.append("project-1", "{}", T0);
    });
    expect(projects.getProjectHead("project-1")).toBeDefined();
    expect(outbox.listUnpublished(10)).toHaveLength(1);
  });

  it("rolls back every write when the work throws", () => {
    expect(() =>
      runInTransaction(store.database, () => {
        insertProject();
        outbox.append("project-1", "{}", T0);
        throw new Error("boom");
      }),
    ).toThrow("boom");

    expect(store.database.isTransaction).toBe(false);
    expect(projects.getProjectHead("project-1")).toBeUndefined();
    expect(outbox.listUnpublished(10)).toEqual([]);
  });

  it("rejects asynchronous and nested work", () => {
    expect(() =>
      runInTransaction(store.database, () => {
        insertProject();
        return Promise.resolve();
      }),
    ).toThrow(TypeError);
    expect(projects.getProjectHead("project-1")).toBeUndefined();

    expect(() =>
      runInTransaction(store.database, () => runInTransaction(store.database, () => undefined)),
    ).toThrow(NestedTransactionError);
    expect(store.database.isTransaction).toBe(false);
  });
});
