/*
 * Integration tests for autosave, explicit save, crash recovery, and database migrations
 * (Requirements 9.1 to 9.4). Each test runs the real local service through
 * `startProjectService` against a temporary data root and a real SQLite database, and
 * drives it over HTTP and the events WebSocket with the editor's own service client.
 *
 * A crash is simulated by abandoning a running service without its shutdown hooks: the
 * HTTP listener and the database are closed directly, so pending autosaves are not
 * flushed and the session marker still says the session is active. The next launch on
 * the same data root then sees an unexpected exit.
 */
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  CONTRACT_SCHEMA_VERSION,
  StructuredErrorSchema,
  WebSocketEventV1Schema,
  type CommandEnvelopeV1,
  type ProjectSnapshotV1,
  type WebSocketEventV1,
} from "@opencut/contracts";
import { getDatabaseSchemaVersion, migrateDatabase } from "@opencut/project-store/migrations";
import { getProjectDirectoryPaths, getStoragePaths } from "@opencut/project-store/paths";
import {
  ProjectRepository,
  SnapshotRepository,
  type SnapshotRecord,
} from "@opencut/project-store/repository";
import {
  CURRENT_DATABASE_SCHEMA_VERSION,
  CURRENT_PROJECT_SCHEMA_VERSION,
} from "@opencut/project-store/schema-version";
import {
  nodeAtomicWriteFileSystem,
  validateSnapshotFile,
  type AtomicWriteFileHandle,
  type AtomicWriteFileSystem,
} from "@opencut/project-store/snapshots";
import { projectSnapshotsEqual } from "@opencut/timeline-core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { z } from "zod";

import { FakeClock } from "../../../../packages/test-fixtures/src/fake-clock.js";
import { ServiceError as ClientServiceError } from "../../../editor-web/src/api/errors.js";
import {
  createServiceClient,
  type ServiceClient,
} from "../../../editor-web/src/api/service-client.js";
import { startProjectService, type ProjectApi } from "../projects/project-api.js";
import type { LocalServiceHandle } from "../server.js";

const INACTIVITY_MS = 2_000;
const RETRY_DELAYS_MS = [1_000, 5_000] as const;
const START_TIME_MS = Date.parse("2025-03-01T09:00:00.000Z");

// ---------------------------------------------------------------------------------------
// Fault injection for snapshot file writes
// ---------------------------------------------------------------------------------------

type FaultStep = "open" | "write" | "rename";

interface Fault {
  readonly step: FaultStep;
  readonly code: string;
  remaining: number;
}

/**
 * Real filesystem operations with scheduled failures for snapshot temporary files. A
 * failed `write` first writes half of the bytes, as an interrupted write would. Opens that
 * are not snapshot temporary files (directory syncs) always pass through.
 */
class FaultyFileSystem implements AtomicWriteFileSystem {
  readonly #faults: Fault[] = [];
  #truncatedWrites = 0;
  renameAttempts = 0;

  /** Fails the next `times` attempts of `step` with an error carrying `code`. */
  public fail(step: FaultStep, code: string, times = 1): void {
    this.#faults.push({ step, code, remaining: times });
  }

  /** The next `count` snapshot files are written truncated but reported as complete. */
  public truncateNextWrites(count = 1): void {
    this.#truncatedWrites += count;
  }

  public async open(path: string, flags: string, mode?: number): Promise<AtomicWriteFileHandle> {
    if (flags !== "wx") return nodeAtomicWriteFileSystem.open(path, flags, mode);
    this.#throwIfScheduled("open");
    const handle = await nodeAtomicWriteFileSystem.open(path, flags, mode);
    return {
      writeFile: async (data) => {
        const half = data.subarray(0, Math.floor(data.length / 2));
        const fault = this.#take("write");
        if (fault !== null) {
          await handle.writeFile(half);
          throw fault;
        }
        if (this.#truncatedWrites > 0) {
          this.#truncatedWrites -= 1;
          await handle.writeFile(half);
          return;
        }
        await handle.writeFile(data);
      },
      sync: () => handle.sync(),
      close: () => handle.close(),
    };
  }

  public async rename(from: string, to: string): Promise<void> {
    this.renameAttempts += 1;
    this.#throwIfScheduled("rename");
    await nodeAtomicWriteFileSystem.rename(from, to);
  }

  public rm(path: string, options: { force: boolean }): Promise<void> {
    return nodeAtomicWriteFileSystem.rm(path, options);
  }

  #take(step: FaultStep): Error | null {
    const fault = this.#faults.find(
      (candidate) => candidate.step === step && candidate.remaining > 0,
    );
    if (fault === undefined) return null;
    fault.remaining -= 1;
    return Object.assign(new Error(`Simulated ${fault.code} during ${step}`), { code: fault.code });
  }

  #throwIfScheduled(step: FaultStep): void {
    const fault = this.#take(step);
    if (fault !== null) throw fault;
  }
}

// ---------------------------------------------------------------------------------------
// Service harness
// ---------------------------------------------------------------------------------------

interface Instance {
  readonly handle: LocalServiceHandle;
  readonly api: ProjectApi;
  readonly client: ServiceClient;
  readonly clock: FakeClock;
  readonly fs: FaultyFileSystem;
}

let dataRoot: string;
let launches = 0;
let keyCounter = 0;
const running: Instance[] = [];
const sockets: WebSocket[] = [];
const extraRoots: string[] = [];

const nextKey = (prefix: string): string => `${prefix}-${String(++keyCounter)}`;

async function launch(
  options: { retainAutosaves?: number; root?: string } = {},
): Promise<Instance> {
  // Each launch starts an hour after the previous one so timestamps stay ordered.
  const clock = new FakeClock(START_TIME_MS + launches * 3_600_000);
  launches += 1;
  const fs = new FaultyFileSystem();
  const { handle, api } = await startProjectService(
    { dataRoot: options.root ?? dataRoot },
    {
      now: () => new Date(clock.now()),
      snapshotFileSystem: fs,
      autosave: {
        timers: clock,
        retainAutosaves: options.retainAutosaves ?? 10,
        retryDelaysMs: RETRY_DELAYS_MS,
      },
    },
  );
  const client = createServiceClient({
    baseUrl: handle.origin,
    sessionToken: handle.sessionToken,
    createId: () => nextKey("request"),
  });
  const instance = { handle, api, client, clock, fs };
  running.push(instance);
  return instance;
}

/** Graceful shutdown: flushes autosaves and writes the clean-shutdown marker. */
async function shutDown(instance: Instance): Promise<void> {
  running.splice(running.indexOf(instance), 1);
  await instance.handle.close();
}

/** Abandons the service as a crash would: no shutdown hooks, no flush, no clean marker. */
async function crash(instance: Instance): Promise<void> {
  running.splice(running.indexOf(instance), 1);
  await instance.api.autosave.whenIdle();
  for (const socket of sockets.splice(0)) socket.terminate();
  instance.handle.httpServer.closeAllConnections();
  await new Promise<void>((resolve) => instance.handle.httpServer.close(() => resolve()));
  instance.handle.storage.database.close();
}

/** Opens the data root's database directly, for inspecting or damaging a stopped service. */
function withDatabase<T>(root: string, work: (database: DatabaseSync) => T): T {
  const database = new DatabaseSync(getStoragePaths(root).databaseFile);
  try {
    database.exec("PRAGMA foreign_keys = ON");
    return work(database);
  } finally {
    database.close();
  }
}

/** Advances the instance's fake clock and waits for any autosave it started. */
async function advance(instance: Instance, ms: number): Promise<void> {
  instance.clock.advanceBy(ms);
  await instance.api.autosave.whenIdle();
}

async function until(predicate: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Subscribes to the project's events WebSocket the way the editor does. */
async function watchEvents(instance: Instance, projectId: string): Promise<WebSocketEventV1[]> {
  const endpoint = instance.client.eventsEndpoint(projectId);
  const socket = new WebSocket(endpoint.url, endpoint.protocols);
  sockets.push(socket);
  const events: WebSocketEventV1[] = [];
  socket.on("message", (data: Buffer) => {
    events.push(WebSocketEventV1Schema.parse(JSON.parse(data.toString("utf8"))));
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  return events;
}

type AutosaveStatusTuple = [status: string, snapshotId: string | null, failureCode: string | null];

function autosaveStatuses(events: readonly WebSocketEventV1[]): AutosaveStatusTuple[] {
  const statuses: AutosaveStatusTuple[] = [];
  for (const event of events) {
    if (event.type === "project.autosave_changed") {
      statuses.push([event.payload.status, event.payload.snapshotId, event.payload.failureCode]);
    }
  }
  return statuses;
}

function createProject(instance: Instance, name = "Fractions"): Promise<ProjectSnapshotV1> {
  return instance.client.createProject({ name, autosaveInactivityMs: INACTIVITY_MS });
}

let clipCounter = 0;

/** Adds a Caption Clip through POST /commands and returns the new head. */
function addCaption(instance: Instance, head: ProjectSnapshotV1): Promise<ProjectSnapshotV1> {
  const index = ++clipCounter;
  const track = head.variants[head.activeVariantId]?.tracks.find(
    (candidate) => candidate.kind === "caption",
  );
  if (track === undefined) throw new Error("The project has no caption track.");
  const envelope: CommandEnvelopeV1 = {
    id: `command-${String(index)}`,
    idempotencyKey: `command-key-${String(index)}`,
    expectedRevision: head.revision,
    actor: "creator",
    command: {
      type: "add_clip",
      variantId: head.activeVariantId,
      trackId: track.id,
      clip: {
        id: `caption-${String(index)}`,
        assetId: null,
        timelineStartUs: (index - 1) * 1_000_000,
        timelineDurationUs: 1_000_000,
        sourceStartUs: 0,
        sourceDurationUs: 1_000_000,
        transform: null,
        gain: null,
        generatedContent: {
          type: "caption",
          text: `Step ${String(index)}`,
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
  return instance.client.applyCommand(head.projectId, envelope);
}

function undo(instance: Instance, head: ProjectSnapshotV1): Promise<ProjectSnapshotV1> {
  return instance.client.undo(head.projectId, {
    expectedRevision: head.revision,
    idempotencyKey: nextKey("undo"),
  });
}

function redo(instance: Instance, head: ProjectSnapshotV1): Promise<ProjectSnapshotV1> {
  return instance.client.redo(head.projectId, {
    expectedRevision: head.revision,
    idempotencyKey: nextKey("redo"),
  });
}

interface RawResponse {
  readonly status: number;
  readonly replayed: boolean;
  readonly json: unknown;
}

/** POST without the editor client, to see status codes and the replay header. */
async function postSave(
  instance: Instance,
  projectId: string,
  expectedRevision: number,
  idempotencyKey: string,
): Promise<RawResponse> {
  const response = await fetch(`${instance.handle.origin}/api/projects/${projectId}/save`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${instance.handle.sessionToken}`,
      "Content-Type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify({
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      expectedRevision,
      idempotencyKey,
    }),
  });
  return {
    status: response.status,
    replayed: response.headers.get("Idempotent-Replayed") === "true",
    json: (await response.json()) as unknown,
  };
}

function errorOf(response: RawResponse) {
  return z.object({ error: StructuredErrorSchema }).parse(response.json).error;
}

function snapshotRecords(instance: Instance, projectId: string): SnapshotRecord[] {
  return new SnapshotRepository(instance.handle.storage.database).listForProject(projectId);
}

function snapshotRoot(projectId: string, root = dataRoot): string {
  return getProjectDirectoryPaths(getStoragePaths(root), projectId).snapshotRoot;
}

/** Every entry in the project's snapshot directory, including temporary files. */
async function snapshotDirectory(projectId: string): Promise<string[]> {
  try {
    return (await readdir(snapshotRoot(projectId))).sort();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];
    throw error;
  }
}

async function rewriteSnapshotFile(
  record: SnapshotRecord,
  edit: (contents: string) => string,
): Promise<void> {
  const path = join(snapshotRoot(record.projectId), record.fileName);
  await writeFile(path, edit(await readFile(path, "utf8")));
}

const corruptions = {
  checksum: (contents: string): string => {
    const file = JSON.parse(contents) as { payload: { name: string } };
    file.payload.name = "Tampered";
    return JSON.stringify(file);
  },
  truncated: (contents: string): string => contents.slice(0, Math.floor(contents.length / 2)),
  schemaVersion: (contents: string): string => {
    const file = JSON.parse(contents) as { schemaVersion: number };
    file.schemaVersion = CURRENT_PROJECT_SCHEMA_VERSION + 98;
    return JSON.stringify(file);
  },
};

function damageHead(projectId: string): void {
  withDatabase(dataRoot, (database) =>
    database
      .prepare("UPDATE project_heads SET snapshot_json = ? WHERE project_id = ?")
      .run('{"damaged":true}', projectId),
  );
}

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), "opencut-persistence-"));
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  for (const instance of running.splice(0).reverse()) await instance.handle.close();
  for (const root of [dataRoot, ...extraRoots.splice(0)]) {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------------------
// 1. Inactivity autosave with a fake clock (Requirement 9.1)
// ---------------------------------------------------------------------------------------

describe("inactivity autosave", () => {
  it("restarts the countdown on each edit and writes exactly one autosave after the interval", async () => {
    const app = await launch();
    const created = await createProject(app);
    const events = await watchEvents(app, created.projectId);

    let head = await addCaption(app, created);
    await advance(app, 1_500);
    head = await addCaption(app, head);
    await advance(app, 1_500);
    head = await addCaption(app, head);
    await advance(app, INACTIVITY_MS - 1);

    // Five seconds have passed since the first edit, but never two without an edit.
    expect(snapshotRecords(app, created.projectId)).toEqual([]);
    expect(await snapshotDirectory(created.projectId)).toEqual([]);

    await advance(app, 1);

    const records = snapshotRecords(app, created.projectId);
    expect(records).toEqual([
      expect.objectContaining({ kind: "autosave", revision: head.revision }),
    ]);
    const [record] = records;
    if (record === undefined) throw new Error("No autosave was recorded.");
    expect(await snapshotDirectory(created.projectId)).toEqual([record.fileName]);

    const contents = await readFile(join(snapshotRoot(created.projectId), record.fileName), "utf8");
    const validation = validateSnapshotFile(contents, {
      revision: head.revision,
      kind: "autosave",
      checksum: record.checksum,
      supportedSchemaVersion: CURRENT_PROJECT_SCHEMA_VERSION,
    });
    expect(validation.valid && validation.file.payload).toEqual(
      await app.client.loadProject(created.projectId),
    );

    await until(() => autosaveStatuses(events).length >= 3, "autosave status events");
    expect(autosaveStatuses(events)).toEqual([
      ["pending", null, null],
      ["saving", null, null],
      ["saved", record.snapshotId, null],
    ]);

    // Nothing else is scheduled: a long idle period writes no second autosave.
    expect(app.clock.pendingTimerCount()).toBe(0);
    await advance(app, 10 * INACTIVITY_MS);
    expect(snapshotRecords(app, created.projectId)).toHaveLength(1);
  });

  it("keeps the configured autosave count, every explicit save, and the newest valid snapshot", async () => {
    const app = await launch({ retainAutosaves: 2 });
    const created = await createProject(app);
    const projectId = created.projectId;
    const autosaveAt = (revision: number): string => {
      const record = snapshotRecords(app, projectId).find(
        (candidate) => candidate.revision === revision && candidate.kind === "autosave",
      );
      if (record === undefined) throw new Error(`No autosave at revision ${String(revision)}.`);
      return record.snapshotId;
    };

    // Revision 1: autosave.
    let head = await addCaption(app, created);
    await advance(app, INACTIVITY_MS);
    const a1 = autosaveAt(1);

    // Revision 2: explicit save; the autosave that follows reuses it.
    head = await addCaption(app, head);
    await app.client.save(projectId, {
      expectedRevision: head.revision,
      idempotencyKey: nextKey("save"),
    });
    await advance(app, INACTIVITY_MS);
    const explicit = snapshotRecords(app, projectId).find((record) => record.kind === "explicit");
    expect(explicit?.revision).toBe(2);

    // Revisions 3 and 4: autosaves. Retention now drops the oldest autosave.
    head = await addCaption(app, head);
    await advance(app, INACTIVITY_MS);
    const a3 = autosaveAt(3);
    head = await addCaption(app, head);
    await advance(app, INACTIVITY_MS);
    const a4 = autosaveAt(4);
    expect(snapshotRecords(app, projectId).map((record) => record.snapshotId)).toEqual([
      a4,
      a3,
      explicit?.snapshotId,
    ]);
    expect(snapshotRecords(app, projectId).some((record) => record.snapshotId === a1)).toBe(false);

    // Revisions 5 and 6 are written damaged. Revision 4 becomes the newest valid snapshot
    // and is kept even though it falls outside the two newest autosaves.
    app.fs.truncateNextWrites(2);
    head = await addCaption(app, head);
    await advance(app, INACTIVITY_MS);
    const a5 = autosaveAt(5);
    head = await addCaption(app, head);
    await advance(app, INACTIVITY_MS);
    const a6 = autosaveAt(6);

    const remaining = snapshotRecords(app, projectId);
    expect(remaining.map((record) => record.snapshotId)).toEqual([
      a6,
      a5,
      a4,
      explicit?.snapshotId,
    ]);
    // Metadata and files agree: removed snapshots left no files behind.
    expect(await snapshotDirectory(projectId)).toEqual(
      remaining.map((record) => record.fileName).sort(),
    );
    expect(head.revision).toBe(6);
  });
});

// ---------------------------------------------------------------------------------------
// 2. Interrupted snapshot writes (Requirements 9.1, 9.2)
// ---------------------------------------------------------------------------------------

describe("interrupted snapshot writes", () => {
  it.each([
    { step: "write" as const, code: "ENOSPC", failureCode: "STORAGE_FULL" },
    { step: "rename" as const, code: "EIO", failureCode: "SNAPSHOT_WRITE_FAILED" },
  ])(
    "an autosave interrupted during $step leaves no snapshot file and is retried",
    async ({ step, code, failureCode }) => {
      const app = await launch();
      const created = await createProject(app);
      const events = await watchEvents(app, created.projectId);
      let head = await addCaption(app, created);
      head = await addCaption(app, head);

      app.fs.fail(step, code);
      await advance(app, INACTIVITY_MS);

      await until(() => autosaveStatuses(events).length >= 3, "the failed status");
      expect(autosaveStatuses(events)).toEqual([
        ["pending", null, null],
        ["saving", null, null],
        ["failed", null, failureCode],
      ]);
      // Neither the final name nor the temporary file exists, and nothing was recorded.
      expect(await snapshotDirectory(created.projectId)).toEqual([]);
      expect(snapshotRecords(app, created.projectId)).toEqual([]);
      // The committed head and command log are untouched by the failed write.
      expect(await app.client.loadProject(created.projectId)).toEqual(head);
      expect(
        new ProjectRepository(app.handle.storage.database)
          .listCommands(created.projectId)
          .map((record) => record.revision),
      ).toEqual([0, 1, 2]);

      await advance(app, RETRY_DELAYS_MS[0]);

      const [record] = snapshotRecords(app, created.projectId);
      expect(record).toMatchObject({ kind: "autosave", revision: head.revision });
      expect(await snapshotDirectory(created.projectId)).toEqual([record?.fileName]);
      await until(() => autosaveStatuses(events).length >= 5, "the retry statuses");
      expect(autosaveStatuses(events).slice(3)).toEqual([
        ["saving", null, null],
        ["saved", record?.snapshotId ?? "", null],
      ]);
    },
  );

  it("a crash after a failed autosave still recovers every committed edit from the log", async () => {
    const first = await launch();
    const created = await createProject(first, "Decimals");
    let head = await addCaption(first, created);
    head = await addCaption(first, head);
    first.fs.fail("open", "EACCES");
    await advance(first, INACTIVITY_MS);
    expect(first.api.autosave.statusOf(created.projectId)).toBe("failed");
    await crash(first);

    const second = await launch();
    const state = await second.client.getRecovery();
    expect(state.previousSession).toBe("unclean");
    expect(state.offers).toEqual([
      expect.objectContaining({
        projectId: created.projectId,
        kind: "review",
        recoveredRevision: head.revision,
        baseSource: "database",
        snapshot: null,
        unreadableSnapshots: [],
        canAccept: true,
      }),
    ]);
    expect(state.offers[0]?.message).toContain(`up to revision ${String(head.revision)}`);
    expect(state.offers[0]?.message).toContain("No readable autosave was found");

    const decision = await second.client.decideRecovery(created.projectId, {
      decision: "accept",
      idempotencyKey: nextKey("recovery"),
    });
    expect(decision).toMatchObject({ decision: "accepted", revision: head.revision });
    expect(await second.client.loadProject(created.projectId)).toEqual(head);
    expect(snapshotRecords(second, created.projectId)).toEqual([
      expect.objectContaining({ revision: head.revision }),
    ]);
  });

  it("a failed explicit save reports its code and can be retried with the same idempotency key", async () => {
    const app = await launch();
    const created = await createProject(app);
    const head = await addCaption(app, created);
    const key = "save-retry-key";

    app.fs.fail("write", "ENOSPC");
    const full = await postSave(app, created.projectId, head.revision, key);
    expect(full.status).toBe(507);
    expect(errorOf(full)).toMatchObject({ code: "STORAGE_FULL", currentRevision: head.revision });

    // EPERM on rename is retried as transient; four failures in a row exhaust the retries.
    app.fs.fail("rename", "EPERM", 4);
    const renameAttemptsBefore = app.fs.renameAttempts;
    const denied = await postSave(app, created.projectId, head.revision, key);
    expect(denied.status).toBe(500);
    expect(errorOf(denied)).toMatchObject({
      code: "STORAGE_PERMISSION_DENIED",
      currentRevision: head.revision,
    });
    expect(app.fs.renameAttempts - renameAttemptsBefore).toBe(4);

    expect(await snapshotDirectory(created.projectId)).toEqual([]);
    expect(snapshotRecords(app, created.projectId)).toEqual([]);
    expect(
      new ProjectRepository(app.handle.storage.database).getProjectHead(created.projectId),
    ).toMatchObject({ revision: head.revision, savedRevision: null, savedAt: null });

    // Failed attempts stored no response, so the same key now performs the save.
    const saved = await postSave(app, created.projectId, head.revision, key);
    expect(saved).toMatchObject({ status: 200, replayed: false });
    expect(saved.json).toMatchObject({ revision: head.revision });

    const replay = await postSave(app, created.projectId, head.revision, key);
    expect(replay).toMatchObject({ status: 200, replayed: true, json: saved.json });
    const records = snapshotRecords(app, created.projectId);
    expect(records).toEqual([
      expect.objectContaining({ kind: "explicit", revision: head.revision }),
    ]);
    expect(await snapshotDirectory(created.projectId)).toEqual([records[0]?.fileName]);
  });
});

// ---------------------------------------------------------------------------------------
// 3. Corrupt snapshots after an unexpected exit (Requirements 9.3, 9.4)
// ---------------------------------------------------------------------------------------

describe("corrupt autosave snapshots", () => {
  /**
   * Writes autosaves at revisions 1 to 4, crashes, and damages the three newest files:
   * revision 4 with a checksum mismatch, 3 truncated, 2 with an unsupported schema version.
   */
  async function crashWithCorruptAutosaves(): Promise<{
    projectId: string;
    head: ProjectSnapshotV1;
  }> {
    const first = await launch();
    const created = await createProject(first, "Ratios");
    let head = created;
    for (let edit = 0; edit < 4; edit += 1) {
      head = await addCaption(first, head);
      await advance(first, INACTIVITY_MS);
    }
    const records = snapshotRecords(first, created.projectId);
    expect(records.map((record) => record.revision)).toEqual([4, 3, 2, 1]);
    await crash(first);

    const [r4, r3, r2] = records;
    if (r4 === undefined || r3 === undefined || r2 === undefined) throw new Error("Missing record");
    await rewriteSnapshotFile(r4, corruptions.checksum);
    await rewriteSnapshotFile(r3, corruptions.truncated);
    await rewriteSnapshotFile(r2, corruptions.schemaVersion);
    return { projectId: created.projectId, head };
  }

  const unreadable = [
    expect.objectContaining({ revision: 4, reason: "CHECKSUM_MISMATCH" }),
    expect.objectContaining({ revision: 3, reason: "INVALID_JSON" }),
    expect.objectContaining({ revision: 2, reason: "UNSUPPORTED_SCHEMA_VERSION" }),
  ];

  it("walks back to the older valid autosave and reports the unreadable ones when the database is intact", async () => {
    const { projectId, head } = await crashWithCorruptAutosaves();

    const second = await launch();
    const [offer, ...others] = (await second.client.getRecovery()).offers;
    expect(others).toEqual([]);
    expect(offer).toMatchObject({
      projectId,
      kind: "review",
      recoveredRevision: 4,
      baseSource: "autosave",
      snapshot: expect.objectContaining({ kind: "autosave", revision: 1 }),
      editsAfterSnapshot: 3,
      unreadableSnapshots: unreadable,
      lostRevisions: null,
      canAccept: true,
    });
    expect(offer?.message).toContain("kept every committed edit, up to revision 4");
    expect(offer?.message).toContain("newest readable autosave is from revision 1");
    expect(offer?.message).toContain("3 newer autosaves could not be read and were skipped");

    const decision = await second.client.decideRecovery(projectId, {
      decision: "accept",
      idempotencyKey: nextKey("recovery"),
    });
    expect(decision).toMatchObject({ decision: "accepted", revision: 4 });
    expect(await second.client.loadProject(projectId)).toEqual(head);
  });

  it("restores from the older valid autosave plus the edit log when the head is also damaged", async () => {
    const { projectId, head } = await crashWithCorruptAutosaves();
    damageHead(projectId);

    const second = await launch();
    const [offer] = (await second.client.getRecovery()).offers;
    expect(offer).toMatchObject({
      projectId,
      kind: "restore",
      committedRevision: 4,
      recoveredRevision: 4,
      baseSource: "autosave",
      snapshot: expect.objectContaining({ revision: 1 }),
      editsAfterSnapshot: 3,
      unreadableSnapshots: unreadable,
      lostRevisions: null,
      canAccept: true,
    });
    expect(offer?.message).toContain("can be restored to revision 4");
    expect(offer?.message).toContain("from the autosave from revision 1 plus 3 edits");
    expect(offer?.message).toContain(
      "3 newer autosaves could not be read, so revision 1 is the last valid saved state",
    );

    await second.client.decideRecovery(projectId, {
      decision: "accept",
      idempotencyKey: nextKey("recovery"),
    });
    const restored = await second.client.loadProject(projectId);
    expect(restored.revision).toBe(4);
    expect(projectSnapshotsEqual(restored, head)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------
// 4. Interrupted migration
// ---------------------------------------------------------------------------------------

describe("interrupted database migration", () => {
  const TABLE_COLUMNS = {
    projects: "id, schema_version, name, settings_json, created_at, updated_at",
    project_heads: "project_id, revision, snapshot_json, saved_revision, saved_at",
    project_commands:
      "project_id, revision, operation, operation_id, envelope_json, history_cursor, created_at",
    project_history_checkpoints: "project_id, position, snapshot_json",
  } as const;

  function dumpProjectTables(database: DatabaseSync): Record<string, unknown[]> {
    return Object.fromEntries(
      Object.entries(TABLE_COLUMNS).map(([table, columns]) => [
        table,
        database.prepare(`SELECT ${columns} FROM ${table} ORDER BY 1, 2`).all(),
      ]),
    );
  }

  function tableNames(database: DatabaseSync): string[] {
    return (
      database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as { name: string }[]
    ).map((row) => row.name);
  }

  function appliedVersions(database: DatabaseSync): number[] {
    return (
      database.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as {
        version: number;
      }[]
    ).map((row) => row.version);
  }

  it("rolls back a migration that fails part-way, keeps the data, and completes on a later run", async () => {
    // Build real project data with the current service in a separate data root.
    const sourceRoot = await mkdtemp(join(tmpdir(), "opencut-migration-source-"));
    extraRoots.push(sourceRoot);
    const source = await launch({ root: sourceRoot });
    const created = await createProject(source, "Percentages");
    let head = await addCaption(source, created);
    head = await addCaption(source, head);
    await shutDown(source);

    // Copy it into a database that stops at schema version 2.
    withDatabase(dataRoot, (database) => {
      migrateDatabase(database, { targetVersion: 2 });
      database.prepare("ATTACH DATABASE ? AS source").run(getStoragePaths(sourceRoot).databaseFile);
      for (const [table, columns] of Object.entries(TABLE_COLUMNS)) {
        database.exec(
          `INSERT INTO main.${table} (${columns}) SELECT ${columns} FROM source.${table}`,
        );
      }
      database.exec("DETACH DATABASE source");
      // Migration 4 rebuilds project_commands: it creates the new table, copies the rows,
      // drops the old table, and renames the new one. A view over the old table makes the
      // final rename fail, after the earlier statements of migration 4 (and all of
      // migration 3) already ran in the same transaction.
      database.exec(
        `CREATE VIEW command_counts AS
           SELECT project_id, count(*) AS commands FROM project_commands GROUP BY project_id`,
      );
    });
    const before = withDatabase(dataRoot, dumpProjectTables);
    expect(before.project_commands).toHaveLength(3);

    const assertStillAtVersion2 = (): void =>
      withDatabase(dataRoot, (database) => {
        expect(getDatabaseSchemaVersion(database)).toBe(2);
        expect(appliedVersions(database)).toEqual([1, 2]);
        expect(dumpProjectTables(database)).toEqual(before);
        const tables = tableNames(database);
        expect(tables).not.toContain("project_snapshots");
        expect(tables).not.toContain("project_commands_v4");
      });

    // Directly, with an explicit target version.
    withDatabase(dataRoot, (database) => {
      expect(() => migrateDatabase(database, { targetVersion: 4 })).toThrow(/command_counts/);
    });
    assertStillAtVersion2();

    // And through service startup, which migrates to the current version.
    await expect(startProjectService({ dataRoot })).rejects.toThrow(/command_counts/);
    assertStillAtVersion2();

    // Once the obstruction is gone, the next startup completes every migration.
    withDatabase(dataRoot, (database) => database.exec("DROP VIEW command_counts"));
    const app = await launch();
    expect(getDatabaseSchemaVersion(app.handle.storage.database)).toBe(
      CURRENT_DATABASE_SCHEMA_VERSION,
    );
    expect(appliedVersions(app.handle.storage.database)).toHaveLength(
      CURRENT_DATABASE_SCHEMA_VERSION,
    );
    expect(await app.client.loadProject(created.projectId)).toEqual(head);

    // The migrated project keeps working, including undo through migrated checkpoints.
    const edited = await addCaption(app, head);
    expect(edited.revision).toBe(head.revision + 1);
    const undone = await undo(app, edited);
    expect(projectSnapshotsEqual(undone, head)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------
// 5. Command replay after a damaged or rolled-back head (Requirements 9.3, 9.4)
// ---------------------------------------------------------------------------------------

type BreakHead = (projectId: string, states: readonly ProjectSnapshotV1[]) => void;

const HEAD_FAULTS: { label: string; opensBeforeRestore: boolean; breakHead: BreakHead }[] = [
  {
    label: "damaged",
    opensBeforeRestore: false,
    breakHead: (projectId) => damageHead(projectId),
  },
  {
    // The head holds an older, internally valid revision, as after a lost write.
    label: "rolled back",
    opensBeforeRestore: true,
    breakHead: (projectId, states) => {
      const stale = states[3];
      if (stale === undefined) throw new Error("Missing revision 3");
      withDatabase(dataRoot, (database) =>
        database
          .prepare("UPDATE project_heads SET revision = ?, snapshot_json = ? WHERE project_id = ?")
          .run(stale.revision, JSON.stringify(stale), projectId),
      );
    },
  },
];

describe("command replay on restore", () => {
  it.each(HEAD_FAULTS)(
    "rebuilds the committed state and undo history when the stored head is $label",
    async ({ breakHead, opensBeforeRestore }) => {
      const first = await launch();
      const created = await createProject(first, "Probability");
      // states[n] is the head at revision n.
      const states: ProjectSnapshotV1[] = [created];
      const record = (snapshot: ProjectSnapshotV1): ProjectSnapshotV1 => {
        states.push(snapshot);
        return snapshot;
      };
      let head = record(await addCaption(first, created)); // 1: a
      head = record(await addCaption(first, head)); // 2: b
      await advance(first, INACTIVITY_MS); // autosave at revision 2
      head = record(await addCaption(first, head)); // 3: c
      head = record(await addCaption(first, head)); // 4: d
      head = record(await undo(first, head)); // 5: back to c
      head = record(await redo(first, head)); // 6: d again
      head = record(await addCaption(first, head)); // 7: e
      const committed = head;
      expect(snapshotRecords(first, created.projectId).map((r) => r.revision)).toEqual([2]);
      await crash(first);

      breakHead(created.projectId, states);
      const readHeadJson = (): string | undefined =>
        withDatabase(
          dataRoot,
          (database) =>
            new ProjectRepository(database).getProjectHead(created.projectId)?.snapshotJson,
        );
      const brokenHeadJson = readHeadJson();

      const second = await launch();
      const recovery = await second.client.getRecovery();
      expect(recovery.previousSession).toBe("unclean");
      expect(recovery.offers).toEqual([
        expect.objectContaining({
          projectId: created.projectId,
          kind: "restore",
          committedRevision: 7,
          recoveredRevision: 7,
          baseSource: "autosave",
          snapshot: expect.objectContaining({ revision: 2 }),
          editsAfterSnapshot: 5,
          lostRevisions: null,
          undoHistory: "full",
          canAccept: true,
        }),
      ]);

      // Nothing is written before the Creator accepts.
      expect(readHeadJson()).toBe(brokenHeadJson);
      if (opensBeforeRestore) {
        expect((await second.client.loadProject(created.projectId)).revision).toBe(3);
      } else {
        await expect(second.client.loadProject(created.projectId)).rejects.toBeInstanceOf(
          ClientServiceError,
        );
      }

      const decision = await second.client.decideRecovery(created.projectId, {
        decision: "accept",
        idempotencyKey: nextKey("recovery"),
      });
      expect(decision).toMatchObject({ decision: "accepted", revision: 7 });

      const restored = await second.client.loadProject(created.projectId);
      expect(restored.revision).toBe(committed.revision);
      expect(restored.history.cursor).toBe(committed.history.cursor);
      expect(projectSnapshotsEqual(restored, committed)).toBe(true);
      expect((await second.client.getRecovery()).offers).toEqual([]);

      // Undo walks back through every edit, including those before the autosave.
      const expectedUndo = [states[6], states[3], states[2], states[1], states[0]];
      let current = restored;
      for (const expected of expectedUndo) {
        current = await undo(second, current);
        if (expected === undefined) throw new Error("Missing expected state");
        expect(projectSnapshotsEqual(current, expected)).toBe(true);
      }
      for (let step = 0; step < expectedUndo.length; step += 1) {
        current = await redo(second, current);
      }
      expect(projectSnapshotsEqual(current, committed)).toBe(true);
      expect(current.revision).toBe(committed.revision + 2 * expectedUndo.length);
    },
  );
});

// ---------------------------------------------------------------------------------------
// 6. Explicit save survives a crash (Requirement 9.2)
// ---------------------------------------------------------------------------------------

describe("explicit save", () => {
  it("keeps the saved revision and snapshot across a crash and makes no offer when nothing changed", async () => {
    const first = await launch();
    const created = await createProject(first, "Algebra");
    let head = await addCaption(first, created);
    head = await addCaption(first, head);
    const saved = await first.client.save(created.projectId, {
      expectedRevision: head.revision,
      idempotencyKey: nextKey("save"),
    });
    expect(saved).toEqual({
      revision: head.revision,
      savedAt: new Date(first.clock.now()).toISOString(),
    });
    await crash(first);

    const second = await launch();
    expect(await second.client.getRecovery()).toEqual({
      status: "ready",
      previousSession: "unclean",
      offers: [],
    });
    expect(await second.client.loadProject(created.projectId)).toEqual(head);
    expect(
      new ProjectRepository(second.handle.storage.database).getProjectHead(created.projectId),
    ).toMatchObject({
      revision: head.revision,
      savedRevision: head.revision,
      savedAt: saved.savedAt,
    });

    const records = snapshotRecords(second, created.projectId);
    expect(records).toEqual([
      expect.objectContaining({
        kind: "explicit",
        revision: head.revision,
        createdAt: saved.savedAt,
      }),
    ]);
    const [record] = records;
    if (record === undefined) throw new Error("No explicit snapshot was recorded.");
    const contents = await readFile(join(snapshotRoot(created.projectId), record.fileName), "utf8");
    const validation = validateSnapshotFile(contents, {
      snapshotId: record.snapshotId,
      revision: head.revision,
      kind: "explicit",
      checksum: record.checksum,
      supportedSchemaVersion: CURRENT_PROJECT_SCHEMA_VERSION,
    });
    expect(validation.valid && validation.file.payload).toEqual(head);

    // An edit after the save is unsaved work, so the next crash does produce an offer.
    const edited = await addCaption(second, head);
    await crash(second);
    const third = await launch();
    expect((await third.client.getRecovery()).offers).toEqual([
      expect.objectContaining({
        projectId: created.projectId,
        kind: "review",
        savedRevision: head.revision,
        recoveredRevision: edited.revision,
        baseSource: "explicit",
        editsAfterSnapshot: 1,
      }),
    ]);
  });
});
