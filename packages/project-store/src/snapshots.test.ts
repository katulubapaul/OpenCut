import { mkdtemp, open, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  nodeAtomicWriteFileSystem,
  writeFileAtomic,
  type AtomicWriteFileSystem,
} from "./atomic-write.js";
import { openProjectStoreDatabase, type ProjectStoreDatabase } from "./database.js";
import { ProjectRepository, type SnapshotRecord } from "./project-repository.js";
import {
  canonicalJson,
  computePayloadChecksum,
  serializeSnapshotFile,
  SNAPSHOT_FILE_SUFFIX,
  validateSnapshotFile,
  type SnapshotHeader,
  type SnapshotKind,
} from "./snapshot-file.js";
import { planSnapshotRetention, type RetentionCandidate } from "./snapshot-retention.js";
import { ProjectSnapshotStore } from "./snapshot-store.js";
import { runInTransaction } from "./transaction.js";

const temporaryDirectories: string[] = [];

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "opencut-snapshots-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { force: true, recursive: true })),
  );
});

function header(overrides: Partial<SnapshotHeader> = {}): SnapshotHeader {
  return {
    snapshotId: "snap-1",
    schemaVersion: 1,
    projectId: "project-1",
    revision: 4,
    createdAt: "2025-01-01T00:00:00.000Z",
    kind: "autosave",
    ...overrides,
  };
}

function payloadFor(projectId = "project-1", revision = 4) {
  return { projectId, revision, name: "Lesson", variants: { b: [1, 2], a: { z: null, y: true } } };
}

function errnoError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`simulated ${code}`), { code });
}

describe("snapshot checksums", () => {
  it("hashes canonical JSON so key order and whitespace do not matter", () => {
    expect(canonicalJson({ b: 1, a: [true, null, { d: "x", c: 2 }] })).toBe(
      '{"a":[true,null,{"c":2,"d":"x"}],"b":1}',
    );
    expect(computePayloadChecksum({ b: 1, a: 2 })).toBe(computePayloadChecksum({ a: 2, b: 1 }));
    expect(computePayloadChecksum({ a: 1 })).not.toBe(computePayloadChecksum({ a: 2 }));
    expect(computePayloadChecksum({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
    expect(() => canonicalJson({ a: Number.NaN })).toThrow(TypeError);
    expect(() => canonicalJson({ a: new Date(0) })).toThrow(TypeError);
  });

  it("writes the header, payload, and checksum, and validates the round trip", () => {
    const serialized = serializeSnapshotFile(header(), payloadFor());
    const result = validateSnapshotFile(serialized.contents, {
      snapshotId: "snap-1",
      projectId: "project-1",
      checksum: serialized.checksum,
      supportedSchemaVersion: 1,
    });

    expect(serialized.fileName).toBe(`000000000004-autosave-snap-1${SNAPSHOT_FILE_SUFFIX}`);
    expect(serialized.byteLength).toBe(Buffer.byteLength(serialized.contents));
    expect(result).toEqual({
      valid: true,
      file: expect.objectContaining({
        format: "opencut.project-snapshot",
        formatVersion: 1,
        ...header(),
        checksum: { algorithm: "sha256", value: serialized.checksum },
        payload: payloadFor(),
      }),
    });
  });

  it("rejects payloads that do not match the header", () => {
    expect(() => serializeSnapshotFile(header(), payloadFor("other-project"))).toThrow(TypeError);
    expect(() => serializeSnapshotFile(header({ snapshotId: "../x" }), payloadFor())).toThrow(
      TypeError,
    );
  });

  it("reports corrupt, truncated, tampered, and mismatched files", () => {
    const { contents, checksum } = serializeSnapshotFile(header(), payloadFor());
    const file = JSON.parse(contents) as Record<string, unknown>;
    const tamperedPayload = JSON.stringify({ ...file, payload: { ...payloadFor(), name: "X" } });
    const tamperedHeader = JSON.stringify({ ...file, revision: 5 });
    const extraField = JSON.stringify({ ...file, extra: true });

    expect(validateSnapshotFile(contents.slice(0, contents.length / 2))).toMatchObject({
      valid: false,
      reason: "INVALID_JSON",
    });
    expect(validateSnapshotFile("{}")).toMatchObject({ valid: false, reason: "INVALID_FORMAT" });
    expect(validateSnapshotFile(extraField)).toMatchObject({ reason: "INVALID_FORMAT" });
    expect(validateSnapshotFile(tamperedPayload)).toMatchObject({ reason: "CHECKSUM_MISMATCH" });
    expect(validateSnapshotFile(tamperedHeader)).toMatchObject({ reason: "HEADER_MISMATCH" });
    expect(validateSnapshotFile(contents, { projectId: "project-2" })).toMatchObject({
      reason: "HEADER_MISMATCH",
    });
    expect(validateSnapshotFile(contents, { checksum: "0".repeat(64) })).toMatchObject({
      reason: "HEADER_MISMATCH",
    });
    expect(validateSnapshotFile(contents, { supportedSchemaVersion: 2 })).toMatchObject({
      reason: "UNSUPPORTED_SCHEMA_VERSION",
    });
    expect(validateSnapshotFile(contents, { checksum }).valid).toBe(true);
  });
});

describe("writeFileAtomic", () => {
  it("writes complete contents and leaves no temporary files", async () => {
    const directory = await makeTemporaryDirectory();
    const target = join(directory, "a.snapshot.json");

    await writeFileAtomic(target, "first");
    await writeFileAtomic(target, "second");

    expect(await readFile(target, "utf8")).toBe("second");
    expect(await readdir(directory)).toEqual(["a.snapshot.json"]);
  });

  it("never creates the final name when the write fails midway", async () => {
    const directory = await makeTemporaryDirectory();
    const target = join(directory, "b.snapshot.json");
    const data = Buffer.from("x".repeat(4096));
    let partialPath: string | null = null;

    const failingFs: AtomicWriteFileSystem = {
      ...nodeAtomicWriteFileSystem,
      open: async (path, flags, mode) => {
        const handle = await open(path, flags, mode);
        return {
          writeFile: async (bytes) => {
            // Half the bytes reach the disk, then the device fails.
            await handle.writeFile(bytes.subarray(0, bytes.length / 2));
            partialPath = path;
            throw errnoError("ENOSPC");
          },
          sync: () => handle.sync(),
          close: () => handle.close(),
        };
      },
    };

    await expect(writeFileAtomic(target, data, { fs: failingFs })).rejects.toMatchObject({
      code: "ENOSPC",
    });
    expect(partialPath).not.toBeNull();
    expect(partialPath).not.toBe(target);
    expect(await readdir(directory)).toEqual([]);
  });

  it("keeps the previous contents when the rename fails", async () => {
    const directory = await makeTemporaryDirectory();
    const target = join(directory, "c.snapshot.json");
    await writeFile(target, "previous");

    const failingFs: AtomicWriteFileSystem = {
      ...nodeAtomicWriteFileSystem,
      rename: () => Promise.reject(errnoError("EXDEV")),
    };

    await expect(writeFileAtomic(target, "next", { fs: failingFs })).rejects.toMatchObject({
      code: "EXDEV",
    });
    expect(await readFile(target, "utf8")).toBe("previous");
    expect(await readdir(directory)).toEqual(["c.snapshot.json"]);
  });

  it("retries a rename that fails transiently", async () => {
    const directory = await makeTemporaryDirectory();
    const target = join(directory, "d.snapshot.json");
    let failures = 1;
    const flakyFs: AtomicWriteFileSystem = {
      ...nodeAtomicWriteFileSystem,
      rename: (from, to) =>
        failures-- > 0
          ? Promise.reject(errnoError("EBUSY"))
          : nodeAtomicWriteFileSystem.rename(from, to),
    };

    await writeFileAtomic(target, "done", { fs: flakyFs });
    expect(await readFile(target, "utf8")).toBe("done");
  });
});

describe("planSnapshotRetention", () => {
  function candidate(id: string, kind: SnapshotKind, revision: number): RetentionCandidate {
    return {
      snapshotId: id,
      kind,
      revision,
      createdAt: `2025-01-01T00:00:${String(revision).padStart(2, "0")}.000Z`,
    };
  }

  const candidates = [
    candidate("a1", "autosave", 1),
    candidate("e2", "explicit", 2),
    candidate("a3", "autosave", 3),
    candidate("a4", "autosave", 4),
    candidate("a5", "autosave", 5),
  ];

  it("keeps the newest autosaves and every explicit save", () => {
    expect(
      planSnapshotRetention(candidates, { retainAutosaves: 2, newestValidSnapshotId: "a5" }),
    ).toEqual({ keep: ["a5", "a4", "e2"], remove: ["a3", "a1"] });
  });

  it("keeps the newest valid snapshot even when it is older than the retained autosaves", () => {
    expect(
      planSnapshotRetention(candidates, { retainAutosaves: 2, newestValidSnapshotId: "a3" }),
    ).toEqual({ keep: ["a5", "a4", "a3", "e2"], remove: ["a1"] });
  });

  it("never removes explicit saves, even when there are many", () => {
    const explicit = [1, 2, 3, 4].map((revision) =>
      candidate(`e${revision}`, "explicit", revision),
    );
    expect(
      planSnapshotRetention(explicit, { retainAutosaves: 1, newestValidSnapshotId: null }).remove,
    ).toEqual([]);
  });

  it("rejects a retention count below one", () => {
    expect(() =>
      planSnapshotRetention(candidates, { retainAutosaves: 0, newestValidSnapshotId: null }),
    ).toThrow(RangeError);
  });
});

describe("ProjectSnapshotStore", () => {
  let store: ProjectStoreDatabase;
  let snapshots: ProjectSnapshotStore;

  beforeEach(async () => {
    store = await openProjectStoreDatabase(await makeTemporaryDirectory());
    snapshots = new ProjectSnapshotStore(store);
    new ProjectRepository(store.database).insertProject({
      projectId: "project-1",
      schemaVersion: 1,
      name: "Lesson",
      settingsJson: "{}",
      revision: 0,
      snapshotJson: "{}",
      createdAt: "2025-01-01T00:00:00.000Z",
    });
  });

  afterEach(() => {
    store.database.close();
  });

  async function writeAndRecord(id: string, kind: SnapshotKind, revision: number) {
    const record = await snapshots.writeFile(
      header({
        snapshotId: id,
        kind,
        revision,
        createdAt: `2025-01-01T00:00:${String(revision).padStart(2, "0")}.000Z`,
      }),
      payloadFor("project-1", revision),
    );
    runInTransaction(store.database, () => snapshots.record(record));
    return record;
  }

  async function snapshotFiles(): Promise<string[]> {
    const directory = join(store.paths.projectsRoot, "project-1", "snapshots");
    return (await readdir(directory)).sort();
  }

  it("writes files into the project's snapshot root and validates them against metadata", async () => {
    const record = await writeAndRecord("s1", "explicit", 3);

    expect(snapshots.repository.findLatestForRevision("project-1", 3)).toEqual(record);
    expect(await snapshotFiles()).toEqual([record.fileName]);
    expect((await snapshots.readSnapshot(record, 1)).valid).toBe(true);

    await writeFile(snapshots.filePath(record), "{ corrupt");
    expect(await snapshots.readSnapshot(record)).toMatchObject({ reason: "INVALID_JSON" });
    await snapshots.discardFile(record);
    expect(await snapshots.readSnapshot(record)).toMatchObject({ reason: "FILE_MISSING" });
  });

  it("prunes old autosaves, keeps explicit saves, and protects the newest valid snapshot", async () => {
    const e1 = await writeAndRecord("e1", "explicit", 1);
    const a2 = await writeAndRecord("a2", "autosave", 2);
    const a3 = await writeAndRecord("a3", "autosave", 3);
    const a4 = await writeAndRecord("a4", "autosave", 4);
    const a5 = await writeAndRecord("a5", "autosave", 5);
    // The two newest autosaves are corrupt, so a3 is the newest valid snapshot.
    await writeFile(snapshots.filePath(a5), "truncated");
    await writeFile(snapshots.filePath(a4), "truncated");

    const result = await snapshots.pruneSnapshots("project-1", { retainAutosaves: 2 });

    expect(result.newestValidSnapshotId).toBe("a3");
    expect(result.removed.map((record) => record.snapshotId)).toEqual(["a2"]);
    expect(snapshots.repository.listForProject("project-1").map((r) => r.snapshotId)).toEqual([
      "a5",
      "a4",
      "a3",
      "e1",
    ]);
    expect(await snapshotFiles()).toEqual(
      [e1, a3, a4, a5].map((record: SnapshotRecord) => record.fileName).sort(),
    );
    expect(a2.fileName).not.toBe(a3.fileName);
  });
});
