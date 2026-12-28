import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { writeFileAtomic, type AtomicWriteFileSystem } from "./atomic-write.js";
import type { ProjectStoreDatabase } from "./database.js";
import { getProjectDirectoryPaths } from "./project-paths.js";
import { SnapshotRepository, type SnapshotRecord } from "./project-repository.js";
import {
  serializeSnapshotFile,
  validateSnapshotFile,
  type SnapshotHeader,
  type SnapshotValidationResult,
} from "./snapshot-file.js";
import { planSnapshotRetention } from "./snapshot-retention.js";
import { runInTransaction } from "./transaction.js";

export interface ProjectSnapshotStoreOptions {
  /** File operations for atomic writes. Tests substitute failing implementations. */
  readonly fs?: AtomicWriteFileSystem;
}

export interface PruneSnapshotsOptions {
  readonly retainAutosaves: number;
  /** Snapshots with another schema version do not count as valid. */
  readonly supportedSchemaVersion?: number;
}

export interface PruneSnapshotsResult {
  readonly removed: readonly SnapshotRecord[];
  /** Snapshot that validated and was protected, or null when none validated. */
  readonly newestValidSnapshotId: string | null;
}

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/**
 * Snapshot files in each project's snapshot root plus their SQLite metadata. Files are
 * written first and recorded afterwards, so every recorded snapshot had a complete file
 * when it was recorded. Callers record snapshots inside the transaction that owns them.
 */
export class ProjectSnapshotStore {
  readonly #storage: ProjectStoreDatabase;
  readonly #repository: SnapshotRepository;
  readonly #fs: AtomicWriteFileSystem | undefined;

  public constructor(storage: ProjectStoreDatabase, options: ProjectSnapshotStoreOptions = {}) {
    this.#storage = storage;
    this.#repository = new SnapshotRepository(storage.database);
    this.#fs = options.fs;
  }

  public get repository(): SnapshotRepository {
    return this.#repository;
  }

  /** Absolute path of a recorded snapshot's file. */
  public filePath(record: Pick<SnapshotRecord, "projectId" | "fileName">): string {
    return join(
      getProjectDirectoryPaths(this.#storage.paths, record.projectId).snapshotRoot,
      record.fileName,
    );
  }

  /**
   * Atomically writes a snapshot file and returns its metadata without recording it.
   * Throws the underlying filesystem error when the write fails.
   */
  public async writeFile(header: SnapshotHeader, payload: unknown): Promise<SnapshotRecord> {
    const serialized = serializeSnapshotFile(header, payload);
    const { snapshotRoot } = getProjectDirectoryPaths(this.#storage.paths, header.projectId);
    await mkdir(snapshotRoot, { recursive: true });
    await writeFileAtomic(
      join(snapshotRoot, serialized.fileName),
      serialized.contents,
      this.#fs === undefined ? {} : { fs: this.#fs },
    );
    return {
      snapshotId: header.snapshotId,
      projectId: header.projectId,
      revision: header.revision,
      kind: header.kind,
      schemaVersion: header.schemaVersion,
      fileName: serialized.fileName,
      checksum: serialized.checksum,
      byteLength: serialized.byteLength,
      createdAt: header.createdAt,
    };
  }

  /** Records a written snapshot. Must run inside the caller's transaction. */
  public record(record: SnapshotRecord): void {
    this.#repository.insert(record);
  }

  /** Removes a written file that was never recorded, for example after a failed commit. */
  public async discardFile(record: Pick<SnapshotRecord, "projectId" | "fileName">): Promise<void> {
    await rm(this.filePath(record), { force: true });
  }

  /**
   * Reads and validates a recorded snapshot against its metadata. A missing file is
   * reported as invalid; other read errors are thrown so callers do not mistake a
   * temporarily unreadable file for a corrupt one.
   */
  public async readSnapshot(
    record: SnapshotRecord,
    supportedSchemaVersion?: number,
  ): Promise<SnapshotValidationResult> {
    let contents: string;
    try {
      contents = await readFile(this.filePath(record), "utf8");
    } catch (error) {
      if (isMissingFile(error)) {
        return { valid: false, reason: "FILE_MISSING", message: "The snapshot file is missing." };
      }
      throw error;
    }
    return validateSnapshotFile(contents, {
      snapshotId: record.snapshotId,
      projectId: record.projectId,
      revision: record.revision,
      kind: record.kind,
      checksum: record.checksum,
      ...(supportedSchemaVersion === undefined ? {} : { supportedSchemaVersion }),
    });
  }

  /**
   * Applies the retention policy to one project. Explicit-save snapshots, the newest
   * `retainAutosaves` autosaves, and the newest snapshot whose file validates are kept.
   * Metadata rows are deleted before files, so a failed file removal leaves only an
   * unrecorded file behind.
   */
  public async pruneSnapshots(
    projectId: string,
    options: PruneSnapshotsOptions,
  ): Promise<PruneSnapshotsResult> {
    const records = this.#repository.listForProject(projectId);
    const autosaveCount = records.filter((record) => record.kind === "autosave").length;
    if (autosaveCount <= options.retainAutosaves) {
      return { removed: [], newestValidSnapshotId: null };
    }

    let newestValidSnapshotId: string | null = null;
    for (const record of records) {
      const result = await this.readSnapshot(record, options.supportedSchemaVersion);
      if (result.valid) {
        newestValidSnapshotId = record.snapshotId;
        break;
      }
    }

    const plan = planSnapshotRetention(records, {
      retainAutosaves: options.retainAutosaves,
      newestValidSnapshotId,
    });
    const removeIds = new Set(plan.remove);
    const removed = records.filter((record) => removeIds.has(record.snapshotId));
    if (removed.length === 0) {
      return { removed: [], newestValidSnapshotId };
    }

    runInTransaction(this.#storage.database, () => {
      for (const record of removed) this.#repository.delete(record.snapshotId);
    });
    for (const record of removed) {
      // An unrecorded leftover file is never read back, so removal failures are not fatal.
      await this.discardFile(record).catch(() => undefined);
    }
    return { removed, newestValidSnapshotId };
  }
}
