import type { DatabaseSync, StatementSync } from "node:sqlite";

import type { SnapshotKind } from "./snapshot-file.js";

/*
 * SQLite repositories for Project state. They store validated JSON produced by callers and
 * contain no editing logic: timeline-core decides every state change, and callers group
 * related writes with runInTransaction so a command, its revision, and its outbox events
 * commit or roll back together.
 */

/**
 * `import_assets` registers Source Assets outside the Edit History; its envelope JSON is
 * `{ "assets": SourceAssetV1[] }` and its history cursor is unchanged.
 * `update_asset_proxy` records a Proxy Media descriptor on one registered Source Asset,
 * also outside the Edit History; its envelope JSON is `{ "assetId": string, "proxy":
 * ProxyDescriptor | null }`. `update_transcript` stores a Transcript produced by
 * transcription, also outside the Edit History; its envelope JSON is `{ "transcript":
 * Transcript }`.
 */
export type ProjectOperation =
  | "create"
  | "command"
  | "undo"
  | "redo"
  | "import_assets"
  | "update_asset_proxy"
  | "update_transcript";

export interface ProjectSummaryRecord {
  readonly projectId: string;
  readonly name: string;
  readonly revision: number;
  readonly updatedAt: string;
}

export interface TrashedProjectRecord extends ProjectSummaryRecord {
  readonly trashedAt: string;
}

export interface ProjectHeadRecord extends ProjectSummaryRecord {
  readonly snapshotJson: string;
  readonly savedRevision: number | null;
  readonly savedAt: string | null;
  readonly createdAt: string;
}

export interface NewProjectRecord {
  readonly projectId: string;
  readonly schemaVersion: number;
  readonly name: string;
  readonly settingsJson: string;
  readonly revision: number;
  readonly snapshotJson: string;
  readonly createdAt: string;
}

export interface ProjectHeadUpdate {
  readonly projectId: string;
  /** Revision the caller read. The update fails if another writer changed the head. */
  readonly previousRevision: number;
  readonly revision: number;
  readonly snapshotJson: string;
  readonly updatedAt: string;
}

export interface ProjectCommandRecord {
  readonly projectId: string;
  readonly revision: number;
  readonly operation: ProjectOperation;
  readonly operationId: string;
  readonly envelopeJson: string | null;
  readonly historyCursor: number;
  readonly createdAt: string;
}

export interface IdempotencyRecord {
  readonly scope: string;
  readonly idempotencyKey: string;
  readonly requestFingerprint: string;
  readonly responseStatus: number;
  readonly responseJson: string;
  readonly createdAt: string;
}

export interface OutboxEventRecord {
  readonly sequence: number;
  readonly projectId: string;
  readonly eventJson: string;
  readonly createdAt: string;
}

export class StaleProjectHeadError extends Error {
  public constructor(projectId: string, previousRevision: number) {
    super(
      `Project ${projectId} is no longer at revision ${String(previousRevision)}; the update was not applied.`,
    );
    this.name = "StaleProjectHeadError";
  }
}

interface HeadRow {
  project_id: string;
  name: string;
  revision: number;
  snapshot_json: string;
  saved_revision: number | null;
  saved_at: string | null;
  created_at: string;
  updated_at: string;
}

interface SummaryRow {
  project_id: string;
  name: string;
  revision: number;
  updated_at: string;
}

interface CommandRow {
  project_id: string;
  revision: number;
  operation: ProjectOperation;
  operation_id: string;
  envelope_json: string | null;
  history_cursor: number;
  created_at: string;
}

interface IdempotencyRow {
  scope: string;
  idempotency_key: string;
  request_fingerprint: string;
  response_status: number;
  response_json: string;
  created_at: string;
}

interface OutboxRow {
  sequence: number;
  project_id: string;
  event_json: string;
  created_at: string;
}

class StatementCache {
  readonly #database: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();

  public constructor(database: DatabaseSync) {
    this.#database = database;
  }

  public get(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (statement === undefined) {
      statement = this.#database.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }
}

export class ProjectRepository {
  readonly #sql: StatementCache;

  public constructor(database: DatabaseSync) {
    this.#sql = new StatementCache(database);
  }

  public listProjects(): ProjectSummaryRecord[] {
    const rows = this.#sql
      .get(
        `SELECT p.id AS project_id, p.name, h.revision, p.updated_at
         FROM projects p JOIN project_heads h ON h.project_id = p.id
         WHERE p.trashed_at IS NULL
         ORDER BY p.updated_at DESC, p.id`,
      )
      .all() as unknown as SummaryRow[];
    return rows.map((row) => ({
      projectId: row.project_id,
      name: row.name,
      revision: row.revision,
      updatedAt: row.updated_at,
    }));
  }

  public getProjectHead(projectId: string): ProjectHeadRecord | undefined {
    const row = this.#sql
      .get(
        `SELECT p.id AS project_id, p.name, h.revision, h.snapshot_json, h.saved_revision,
                h.saved_at, p.created_at, p.updated_at
         FROM projects p JOIN project_heads h ON h.project_id = p.id
         WHERE p.id = ? AND p.trashed_at IS NULL`,
      )
      .get(projectId) as unknown as HeadRow | undefined;
    if (row === undefined) {
      return undefined;
    }
    return {
      projectId: row.project_id,
      name: row.name,
      revision: row.revision,
      snapshotJson: row.snapshot_json,
      savedRevision: row.saved_revision,
      savedAt: row.saved_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  /** Projects in the trash, most recently trashed first. */
  public listTrashedProjects(): TrashedProjectRecord[] {
    const rows = this.#sql
      .get(
        `SELECT p.id AS project_id, p.name, h.revision, p.updated_at, p.trashed_at
         FROM projects p JOIN project_heads h ON h.project_id = p.id
         WHERE p.trashed_at IS NOT NULL
         ORDER BY p.trashed_at DESC, p.id`,
      )
      .all() as unknown as (SummaryRow & { trashed_at: string })[];
    return rows.map((row) => ({
      projectId: row.project_id,
      name: row.name,
      revision: row.revision,
      updatedAt: row.updated_at,
      trashedAt: row.trashed_at,
    }));
  }

  /** The current state of a trashed Project, for showing it in the trash. */
  public getTrashedProjectHead(projectId: string): ProjectHeadRecord | undefined {
    const row = this.#sql
      .get(
        `SELECT p.id AS project_id, p.name, h.revision, h.snapshot_json, h.saved_revision,
                h.saved_at, p.created_at, p.updated_at
         FROM projects p JOIN project_heads h ON h.project_id = p.id
         WHERE p.id = ? AND p.trashed_at IS NOT NULL`,
      )
      .get(projectId) as unknown as HeadRow | undefined;
    return row === undefined
      ? undefined
      : {
          projectId: row.project_id,
          name: row.name,
          revision: row.revision,
          snapshotJson: row.snapshot_json,
          savedRevision: row.saved_revision,
          savedAt: row.saved_at,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };
  }

  /** Moves a Project to the trash. False when it is not a Project outside the trash. */
  public trashProject(projectId: string, trashedAt: string): boolean {
    const result = this.#sql
      .get(`UPDATE projects SET trashed_at = ? WHERE id = ? AND trashed_at IS NULL`)
      .run(trashedAt, projectId);
    return Number(result.changes) === 1;
  }

  /** Takes a Project out of the trash. False when it is not in the trash. */
  public restoreProject(projectId: string, restoredAt: string): boolean {
    const result = this.#sql
      .get(
        `UPDATE projects SET trashed_at = NULL, updated_at = ?
         WHERE id = ? AND trashed_at IS NOT NULL`,
      )
      .run(restoredAt, projectId);
    return Number(result.changes) === 1;
  }

  /**
   * Deletes a trashed Project's records for good: its history, snapshots, jobs, and
   * consents go with it (foreign keys cascade), and its undelivered events. False when
   * it is not in the trash. The caller removes its folder.
   */
  public deleteTrashedProject(projectId: string): boolean {
    const result = this.#sql
      .get(`DELETE FROM projects WHERE id = ? AND trashed_at IS NOT NULL`)
      .run(projectId);
    if (Number(result.changes) !== 1) return false;
    this.#sql.get(`DELETE FROM outbox_events WHERE project_id = ?`).run(projectId);
    return true;
  }

  /** Background work of a Project still queued or running: media, renders, transcription. */
  public activeWorkCount(projectId: string): number {
    const row = this.#sql
      .get(
        `SELECT
           (SELECT count(*) FROM media_jobs
              WHERE project_id = ? AND status IN ('queued', 'running')) +
           (SELECT count(*) FROM render_jobs
              WHERE project_id = ? AND status IN ('queued', 'preparing', 'rendering', 'verifying')) +
           (SELECT count(*) FROM transcriptions
              WHERE project_id = ? AND status IN ('queued', 'extracting_audio', 'transcribing'))
           AS active`,
      )
      .get(projectId, projectId, projectId) as unknown as { active: number };
    return Number(row.active);
  }

  public insertProject(record: NewProjectRecord): void {
    this.#sql
      .get(
        `INSERT INTO projects (id, schema_version, name, settings_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.projectId,
        record.schemaVersion,
        record.name,
        record.settingsJson,
        record.createdAt,
        record.createdAt,
      );
    this.#sql
      .get(`INSERT INTO project_heads (project_id, revision, snapshot_json) VALUES (?, ?, ?)`)
      .run(record.projectId, record.revision, record.snapshotJson);
  }

  /** Compare-and-set update of the current Project state. */
  public updateProjectHead(update: ProjectHeadUpdate): void {
    const result = this.#sql
      .get(
        `UPDATE project_heads SET revision = ?, snapshot_json = ?
         WHERE project_id = ? AND revision = ?`,
      )
      .run(update.revision, update.snapshotJson, update.projectId, update.previousRevision);
    if (Number(result.changes) !== 1) {
      throw new StaleProjectHeadError(update.projectId, update.previousRevision);
    }
    this.#touchProject(update.projectId, update.updatedAt);
  }

  public markSaved(projectId: string, revision: number, savedAt: string): void {
    const result = this.#sql
      .get(
        `UPDATE project_heads SET saved_revision = ?, saved_at = ?
         WHERE project_id = ? AND revision = ?`,
      )
      .run(revision, savedAt, projectId, revision);
    if (Number(result.changes) !== 1) {
      throw new StaleProjectHeadError(projectId, revision);
    }
    this.#touchProject(projectId, savedAt);
  }

  public appendCommand(record: ProjectCommandRecord): void {
    this.#sql
      .get(
        `INSERT INTO project_commands
           (project_id, revision, operation, operation_id, envelope_json, history_cursor, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.projectId,
        record.revision,
        record.operation,
        record.operationId,
        record.envelopeJson,
        record.historyCursor,
        record.createdAt,
      );
  }

  public listCommands(projectId: string): ProjectCommandRecord[] {
    const rows = this.#sql
      .get(
        `SELECT project_id, revision, operation, operation_id, envelope_json, history_cursor,
                created_at
         FROM project_commands WHERE project_id = ? ORDER BY revision`,
      )
      .all(projectId) as unknown as CommandRow[];
    return rows.map((row) => ({
      projectId: row.project_id,
      revision: row.revision,
      operation: row.operation,
      operationId: row.operation_id,
      envelopeJson: row.envelope_json,
      historyCursor: row.history_cursor,
      createdAt: row.created_at,
    }));
  }

  /** Checkpoint JSON ordered by history cursor position, starting at position 0. */
  public listHistoryCheckpoints(projectId: string): string[] {
    const rows = this.#sql
      .get(
        `SELECT snapshot_json FROM project_history_checkpoints
         WHERE project_id = ? ORDER BY position`,
      )
      .all(projectId) as unknown as { snapshot_json: string }[];
    return rows.map((row) => row.snapshot_json);
  }

  /** Discards the redo branch: every checkpoint after `position`. */
  public truncateHistoryCheckpointsAfter(projectId: string, position: number): void {
    this.#sql
      .get(`DELETE FROM project_history_checkpoints WHERE project_id = ? AND position > ?`)
      .run(projectId, position);
  }

  public insertHistoryCheckpoint(projectId: string, position: number, snapshotJson: string): void {
    this.#sql
      .get(
        `INSERT INTO project_history_checkpoints (project_id, position, snapshot_json)
         VALUES (?, ?, ?)`,
      )
      .run(projectId, position, snapshotJson);
  }

  public getIdempotencyRecord(
    scope: string,
    idempotencyKey: string,
  ): IdempotencyRecord | undefined {
    const row = this.#sql
      .get(
        `SELECT scope, idempotency_key, request_fingerprint, response_status, response_json,
                created_at
         FROM idempotency_records WHERE scope = ? AND idempotency_key = ?`,
      )
      .get(scope, idempotencyKey) as unknown as IdempotencyRow | undefined;
    if (row === undefined) {
      return undefined;
    }
    return {
      scope: row.scope,
      idempotencyKey: row.idempotency_key,
      requestFingerprint: row.request_fingerprint,
      responseStatus: row.response_status,
      responseJson: row.response_json,
      createdAt: row.created_at,
    };
  }

  public insertIdempotencyRecord(record: IdempotencyRecord): void {
    this.#sql
      .get(
        `INSERT INTO idempotency_records
           (scope, idempotency_key, request_fingerprint, response_status, response_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.scope,
        record.idempotencyKey,
        record.requestFingerprint,
        record.responseStatus,
        record.responseJson,
        record.createdAt,
      );
  }

  /** Deletes idempotency records created before `before` (an ISO timestamp). */
  public pruneIdempotencyRecords(before: string): number {
    const result = this.#sql
      .get(`DELETE FROM idempotency_records WHERE created_at < ?`)
      .run(before);
    return Number(result.changes);
  }

  #touchProject(projectId: string, updatedAt: string): void {
    this.#sql.get(`UPDATE projects SET updated_at = ? WHERE id = ?`).run(updatedAt, projectId);
  }
}

/** Metadata of a snapshot file in a project's snapshot root. */
export interface SnapshotRecord {
  readonly snapshotId: string;
  readonly projectId: string;
  readonly revision: number;
  readonly kind: SnapshotKind;
  readonly schemaVersion: number;
  /** File name inside the project's snapshot root. Never a path. */
  readonly fileName: string;
  /** Lowercase hex SHA-256 of the canonical payload. */
  readonly checksum: string;
  readonly byteLength: number;
  readonly createdAt: string;
}

interface SnapshotRow {
  snapshot_id: string;
  project_id: string;
  revision: number;
  kind: SnapshotKind;
  schema_version: number;
  file_name: string;
  checksum: string;
  byte_length: number;
  created_at: string;
}

const SNAPSHOT_COLUMNS = `snapshot_id, project_id, revision, kind, schema_version, file_name,
  checksum, byte_length, created_at`;
/** Newest first, matching compareSnapshotsNewestFirst. */
const SNAPSHOT_ORDER = "ORDER BY revision DESC, created_at DESC, snapshot_id DESC";

function toSnapshotRecord(row: SnapshotRow): SnapshotRecord {
  return {
    snapshotId: row.snapshot_id,
    projectId: row.project_id,
    revision: row.revision,
    kind: row.kind,
    schemaVersion: row.schema_version,
    fileName: row.file_name,
    checksum: row.checksum,
    byteLength: row.byte_length,
    createdAt: row.created_at,
  };
}

export class SnapshotRepository {
  readonly #sql: StatementCache;

  public constructor(database: DatabaseSync) {
    this.#sql = new StatementCache(database);
  }

  public insert(record: SnapshotRecord): void {
    this.#sql
      .get(`INSERT INTO project_snapshots (${SNAPSHOT_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        record.snapshotId,
        record.projectId,
        record.revision,
        record.kind,
        record.schemaVersion,
        record.fileName,
        record.checksum,
        record.byteLength,
        record.createdAt,
      );
  }

  /** Every snapshot of a project, newest first. */
  public listForProject(projectId: string): SnapshotRecord[] {
    const rows = this.#sql
      .get(
        `SELECT ${SNAPSHOT_COLUMNS} FROM project_snapshots WHERE project_id = ? ${SNAPSHOT_ORDER}`,
      )
      .all(projectId) as unknown as SnapshotRow[];
    return rows.map(toSnapshotRecord);
  }

  /** Newest snapshot of any kind recorded for one revision. */
  public findLatestForRevision(projectId: string, revision: number): SnapshotRecord | undefined {
    const row = this.#sql
      .get(
        `SELECT ${SNAPSHOT_COLUMNS} FROM project_snapshots
         WHERE project_id = ? AND revision = ? ${SNAPSHOT_ORDER} LIMIT 1`,
      )
      .get(projectId, revision) as unknown as SnapshotRow | undefined;
    return row === undefined ? undefined : toSnapshotRecord(row);
  }

  public delete(snapshotId: string): boolean {
    const result = this.#sql
      .get(`DELETE FROM project_snapshots WHERE snapshot_id = ?`)
      .run(snapshotId);
    return Number(result.changes) === 1;
  }
}

export class OutboxRepository {
  readonly #sql: StatementCache;

  public constructor(database: DatabaseSync) {
    this.#sql = new StatementCache(database);
  }

  public append(projectId: string, eventJson: string, createdAt: string): number {
    const result = this.#sql
      .get(`INSERT INTO outbox_events (project_id, event_json, created_at) VALUES (?, ?, ?)`)
      .run(projectId, eventJson, createdAt);
    return Number(result.lastInsertRowid);
  }

  /** Unpublished events in commit order. */
  public listUnpublished(limit: number): OutboxEventRecord[] {
    const rows = this.#sql
      .get(
        `SELECT sequence, project_id, event_json, created_at FROM outbox_events
         WHERE published_at IS NULL ORDER BY sequence LIMIT ?`,
      )
      .all(limit) as unknown as OutboxRow[];
    return rows.map((row) => ({
      sequence: row.sequence,
      projectId: row.project_id,
      eventJson: row.event_json,
      createdAt: row.created_at,
    }));
  }

  public markPublished(sequence: number, publishedAt: string): void {
    this.#sql
      .get(`UPDATE outbox_events SET published_at = ? WHERE sequence = ? AND published_at IS NULL`)
      .run(publishedAt, sequence);
  }

  /** Deletes events that were published before `before` (an ISO timestamp). */
  public prunePublished(before: string): number {
    const result = this.#sql
      .get(`DELETE FROM outbox_events WHERE published_at IS NOT NULL AND published_at < ?`)
      .run(before);
    return Number(result.changes);
  }
}
