import { mkdtemp, readdir, rm } from "node:fs/promises";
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
import { getProjectDirectoryPaths } from "@opencut/project-store/paths";
import { ProjectRepository } from "@opencut/project-store/repository";
import {
  nodeAtomicWriteFileSystem,
  ProjectSnapshotStore,
  type AtomicWriteFileSystem,
} from "@opencut/project-store/snapshots";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FakeClock } from "../../../../packages/test-fixtures/src/fake-clock.js";
import { AutosaveService } from "./autosave.js";
import { OutboxPublisher } from "./event-publisher.js";
import { ProjectService } from "./project-service.js";

const INACTIVITY_MS = 2_000;

let dataRoot: string;
let storage: ProjectStoreDatabase;
let clock: FakeClock;
let publisher: OutboxPublisher;
let snapshots: ProjectSnapshotStore;
let autosave: AutosaveService;
let service: ProjectService;
let idCounter = 0;

const nextId = (): string => `id-${String(++idCounter).padStart(4, "0")}`;

/** Fails the first `failures` file opens with the given error code. */
function failingFs(code: string, failures = 1): AtomicWriteFileSystem {
  let remaining = failures;
  return {
    ...nodeAtomicWriteFileSystem,
    open: (path, flags, mode) => {
      if (remaining > 0 && flags === "wx") {
        remaining -= 1;
        return Promise.reject(Object.assign(new Error(`simulated ${code}`), { code }));
      }
      return nodeAtomicWriteFileSystem.open(path, flags, mode);
    },
  };
}

function setup(options: { fs?: AtomicWriteFileSystem; retainAutosaves?: number } = {}): void {
  const now = () => new Date(clock.now());
  publisher = new OutboxPublisher(storage.database, { now });
  snapshots = new ProjectSnapshotStore(storage, options.fs === undefined ? {} : { fs: options.fs });
  autosave = new AutosaveService({
    storage,
    publisher,
    snapshots,
    readHead: (projectId) => service.loadProject(projectId),
    timers: clock,
    now,
    createId: nextId,
    retainAutosaves: options.retainAutosaves ?? 10,
    retryDelaysMs: [1_000, 5_000],
  });
  service = new ProjectService({ storage, publisher, snapshots, autosave, now, createId: nextId });
}

async function create(): Promise<ProjectSnapshotV1> {
  const result = await service.createProject(
    { schemaVersion: CONTRACT_SCHEMA_VERSION, name: "Lesson", autosaveInactivityMs: INACTIVITY_MS },
    nextId(),
  );
  return result.body.snapshot;
}

function apply(snapshot: ProjectSnapshotV1, clipId: string): ProjectSnapshotV1 {
  const envelope: CommandEnvelopeV1 = {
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
  return service.applyCommand(
    snapshot.projectId,
    { schemaVersion: CONTRACT_SCHEMA_VERSION, envelope },
    envelope.idempotencyKey,
  ).body.snapshot;
}

function save(snapshot: ProjectSnapshotV1) {
  return service.save(snapshot.projectId, {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    expectedRevision: snapshot.revision,
    idempotencyKey: nextId(),
  });
}

/** Autosave status events delivered to a subscriber, as [status, snapshotId, failureCode]. */
function recordAutosaveEvents(projectId: string) {
  const events: [string, string | null, string | null][] = [];
  publisher.subscribe(projectId, {
    send: (json) => {
      const event: WebSocketEventV1 = WebSocketEventV1Schema.parse(JSON.parse(json));
      if (event.type === "project.autosave_changed") {
        events.push([event.payload.status, event.payload.snapshotId, event.payload.failureCode]);
      }
    },
  });
  return events;
}

async function advance(ms: number): Promise<void> {
  clock.advanceBy(ms);
  await autosave.whenIdle();
}

async function snapshotFiles(projectId: string): Promise<string[]> {
  return (await readdir(getProjectDirectoryPaths(storage.paths, projectId).snapshotRoot)).sort();
}

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), "opencut-autosave-"));
  storage = await openProjectStoreDatabase(dataRoot);
  clock = new FakeClock(Date.parse("2025-01-01T00:00:00.000Z"));
});

afterEach(async () => {
  await autosave.close();
  storage.database.close();
  await rm(dataRoot, { recursive: true, force: true });
});

describe("inactivity autosave", () => {
  it("writes one snapshot after the interval passes without changes, resetting on each change", async () => {
    setup();
    const created = await create();
    const events = recordAutosaveEvents(created.projectId);

    const first = apply(created, "caption-a");
    await advance(1_500);
    const second = apply(first, "caption-b");
    await advance(1_500);
    expect(snapshots.repository.listForProject(created.projectId)).toEqual([]);

    await advance(500);

    const records = snapshots.repository.listForProject(created.projectId);
    expect(records).toEqual([
      expect.objectContaining({ kind: "autosave", revision: second.revision, schemaVersion: 1 }),
    ]);
    const [record] = records;
    if (record === undefined) throw new Error("No autosave was recorded");
    const read = await snapshots.readSnapshot(record, 1);
    expect(read.valid && read.file.payload).toEqual(service.loadProject(created.projectId));
    expect(await snapshotFiles(created.projectId)).toEqual([record.fileName]);
    expect(events).toEqual([
      ["pending", null, null],
      ["saving", null, null],
      ["saved", record.snapshotId, null],
    ]);
    expect(clock.pendingTimerCount()).toBe(0);
  });

  it("reports a failed write, keeps the committed state, and retries", async () => {
    setup({ fs: failingFs("ENOSPC") });
    const created = await create();
    const events = recordAutosaveEvents(created.projectId);
    const edited = apply(created, "caption-a");

    await advance(INACTIVITY_MS);

    expect(events).toEqual([
      ["pending", null, null],
      ["saving", null, null],
      ["failed", null, "STORAGE_FULL"],
    ]);
    expect(snapshots.repository.listForProject(created.projectId)).toEqual([]);
    expect(await snapshotFiles(created.projectId)).toEqual([]);
    // The command log and head remain authoritative after the failed write.
    expect(service.loadProject(created.projectId)).toEqual(edited);
    expect(new ProjectRepository(storage.database).listCommands(created.projectId)).toHaveLength(2);

    await advance(1_000);

    const [record] = snapshots.repository.listForProject(created.projectId);
    expect(record).toMatchObject({ kind: "autosave", revision: edited.revision });
    expect(events.slice(3)).toEqual([
      ["saving", null, null],
      ["saved", record?.snapshotId ?? "", null],
    ]);
  });

  it("keeps the configured number of autosaves and every explicit save", async () => {
    setup({ retainAutosaves: 2 });
    const created = await create();
    const events = recordAutosaveEvents(created.projectId);

    let current = created;
    const autosaveIds: string[] = [];
    let explicitId = "";
    for (const clipId of ["a", "b", "c", "d", "e"]) {
      current = apply(current, clipId);
      if (clipId === "b") {
        await save(current);
        explicitId =
          snapshots.repository.findLatestForRevision(created.projectId, current.revision)
            ?.snapshotId ?? "";
      }
      await advance(INACTIVITY_MS);
      const latest = snapshots.repository.findLatestForRevision(
        created.projectId,
        current.revision,
      );
      if (latest?.kind === "autosave") autosaveIds.push(latest.snapshotId);
    }

    // The explicit save already covered revision 2, so no autosave was written for it.
    expect(autosaveIds).toHaveLength(4);
    expect(events).toContainEqual(["saved", explicitId, null]);
    const remaining = snapshots.repository.listForProject(created.projectId);
    expect(remaining.map((record) => record.snapshotId)).toEqual([
      autosaveIds[3],
      autosaveIds[2],
      explicitId,
    ]);
    expect(await snapshotFiles(created.projectId)).toEqual(
      remaining.map((record) => record.fileName).sort(),
    );
  });

  it("writes pending autosaves when closed", async () => {
    setup();
    const created = await create();
    const edited = apply(created, "caption-a");

    await autosave.close();

    expect(snapshots.repository.listForProject(created.projectId)).toEqual([
      expect.objectContaining({ kind: "autosave", revision: edited.revision }),
    ]);
    expect(clock.pendingTimerCount()).toBe(0);
    apply(edited, "caption-b");
    expect(clock.pendingTimerCount()).toBe(0);
  });
});

describe("explicit save snapshots", () => {
  it("writes a checksummed explicit snapshot of the saved revision", async () => {
    setup();
    const created = await create();
    const edited = apply(created, "caption-a");

    const saved = await save(edited);

    const [record] = snapshots.repository.listForProject(created.projectId);
    expect(record).toMatchObject({
      kind: "explicit",
      revision: edited.revision,
      createdAt: saved.body.savedAt,
    });
    if (record === undefined) throw new Error("No snapshot was recorded");
    const read = await snapshots.readSnapshot(record, 1);
    expect(read.valid && read.file.payload).toEqual(edited);
    expect(await snapshotFiles(created.projectId)).toEqual([record.fileName]);
  });

  it("fails without recording the save when the snapshot cannot be written", async () => {
    setup({ fs: failingFs("ENOSPC") });
    const created = await create();
    const edited = apply(created, "caption-a");

    const body = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      expectedRevision: edited.revision,
      idempotencyKey: "save-key",
    } as const;

    await expect(service.save(created.projectId, body)).rejects.toMatchObject({
      status: 507,
      code: "STORAGE_FULL",
      currentRevision: edited.revision,
    });

    expect(new ProjectRepository(storage.database).getProjectHead(created.projectId)).toMatchObject(
      { revision: edited.revision, savedRevision: null, savedAt: null },
    );
    expect(snapshots.repository.listForProject(created.projectId)).toEqual([]);
    expect(await snapshotFiles(created.projectId)).toEqual([]);

    // The failed attempt stored no response, so a retry with the same key saves.
    await expect(service.save(created.projectId, body)).resolves.toMatchObject({
      status: 200,
      replayed: false,
    });
  });
});
