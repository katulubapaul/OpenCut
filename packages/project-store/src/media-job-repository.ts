import type { DatabaseSync, StatementSync } from "node:sqlite";

/*
 * SQLite repository for the persistent media job queue (migration 5). It stores records
 * produced by the local service's media job scheduler and contains no scheduling logic.
 * Callers group a job change with its outbox event, and with a Project revision when a
 * proxy descriptor is recorded, using runInTransaction.
 */

export type MediaJobOperationRecord = "proxy" | "thumbnail" | "waveform" | "audio_extraction";
export type MediaJobStatusRecord = "queued" | "running" | "completed" | "failed" | "cancelled";

export const MEDIA_JOB_OPERATIONS: readonly MediaJobOperationRecord[] = Object.freeze([
  "proxy",
  "thumbnail",
  "waveform",
  "audio_extraction",
]);

export interface MediaJobRecord {
  readonly jobId: string;
  readonly projectId: string;
  readonly assetId: string;
  readonly operation: MediaJobOperationRecord;
  readonly status: MediaJobStatusRecord;
  /** Attempts started so far. */
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly progressPercent: number;
  readonly progressPhase: string;
  readonly processedDurationUs: number | null;
  /** Operation settings chosen when the job was queued, such as proxy dimensions. */
  readonly settingsJson: string;
  /** Output descriptor; present exactly when the job is completed. */
  readonly outputJson: string | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly errorDetailsJson: string | null;
  readonly cancelRequested: boolean;
  /** Earliest time a queued retry may start. Null means immediately. */
  readonly nextAttemptAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
}

interface MediaJobRow {
  job_id: string;
  project_id: string;
  asset_id: string;
  operation: MediaJobOperationRecord;
  status: MediaJobStatusRecord;
  attempt: number;
  max_attempts: number;
  progress_percent: number;
  progress_phase: string;
  processed_duration_us: number | null;
  settings_json: string;
  output_json: string | null;
  error_code: string | null;
  error_message: string | null;
  error_details_json: string | null;
  cancel_requested: number;
  next_attempt_at: string | null;
  created_at: string;
  updated_at: string;
  started_at: string | null;
  finished_at: string | null;
}

const COLUMNS = `job_id, project_id, asset_id, operation, status, attempt, max_attempts,
  progress_percent, progress_phase, processed_duration_us, settings_json, output_json,
  error_code, error_message, error_details_json, cancel_requested, next_attempt_at,
  created_at, updated_at, started_at, finished_at`;

/**
 * Oldest first. Jobs queued in one transaction share `created_at`, so ties break on
 * insertion order (`rowid`) and run in the order they were planned. Job IDs are random
 * and must not decide the order.
 */
const QUEUE_ORDER = "ORDER BY created_at, rowid";

function toRecord(row: MediaJobRow): MediaJobRecord {
  return {
    jobId: row.job_id,
    projectId: row.project_id,
    assetId: row.asset_id,
    operation: row.operation,
    status: row.status,
    attempt: row.attempt,
    maxAttempts: row.max_attempts,
    progressPercent: row.progress_percent,
    progressPhase: row.progress_phase,
    processedDurationUs: row.processed_duration_us,
    settingsJson: row.settings_json,
    outputJson: row.output_json,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    errorDetailsJson: row.error_details_json,
    cancelRequested: row.cancel_requested === 1,
    nextAttemptAt: row.next_attempt_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export class MediaJobRepository {
  readonly #database: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();

  public constructor(database: DatabaseSync) {
    this.#database = database;
  }

  public insert(record: MediaJobRecord): void {
    this.#sql(
      `INSERT INTO media_jobs (${COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      record.jobId,
      record.projectId,
      record.assetId,
      record.operation,
      record.status,
      record.attempt,
      record.maxAttempts,
      record.progressPercent,
      record.progressPhase,
      record.processedDurationUs,
      record.settingsJson,
      record.outputJson,
      record.errorCode,
      record.errorMessage,
      record.errorDetailsJson,
      record.cancelRequested ? 1 : 0,
      record.nextAttemptAt,
      record.createdAt,
      record.updatedAt,
      record.startedAt,
      record.finishedAt,
    );
  }

  /**
   * Compare-and-set update of every mutable column. Returns false, and writes nothing,
   * when the stored status is no longer `expectedStatus`.
   */
  public update(record: MediaJobRecord, expectedStatus: MediaJobStatusRecord): boolean {
    const result = this.#sql(
      `UPDATE media_jobs SET status = ?, attempt = ?, max_attempts = ?, progress_percent = ?,
         progress_phase = ?, processed_duration_us = ?, output_json = ?, error_code = ?,
         error_message = ?, error_details_json = ?, cancel_requested = ?, next_attempt_at = ?,
         updated_at = ?, started_at = ?, finished_at = ?
       WHERE job_id = ? AND status = ?`,
    ).run(
      record.status,
      record.attempt,
      record.maxAttempts,
      record.progressPercent,
      record.progressPhase,
      record.processedDurationUs,
      record.outputJson,
      record.errorCode,
      record.errorMessage,
      record.errorDetailsJson,
      record.cancelRequested ? 1 : 0,
      record.nextAttemptAt,
      record.updatedAt,
      record.startedAt,
      record.finishedAt,
      record.jobId,
      expectedStatus,
    );
    return Number(result.changes) === 1;
  }

  public get(jobId: string): MediaJobRecord | undefined {
    const row = this.#sql(`SELECT ${COLUMNS} FROM media_jobs WHERE job_id = ?`).get(jobId) as
      MediaJobRow | undefined;
    return row === undefined ? undefined : toRecord(row);
  }

  /** Jobs of one project, oldest first, optionally for one asset. */
  public listForProject(projectId: string, assetId?: string): MediaJobRecord[] {
    const rows = (assetId === undefined
      ? this.#sql(`SELECT ${COLUMNS} FROM media_jobs WHERE project_id = ? ${QUEUE_ORDER}`).all(
          projectId,
        )
      : this.#sql(
          `SELECT ${COLUMNS} FROM media_jobs WHERE project_id = ? AND asset_id = ? ${QUEUE_ORDER}`,
        ).all(projectId, assetId)) as unknown as MediaJobRow[];
    return rows.map(toRecord);
  }

  /** The queued or running job for an asset and operation, if any. */
  public findActive(
    projectId: string,
    assetId: string,
    operation: MediaJobOperationRecord,
  ): MediaJobRecord | undefined {
    const row = this.#sql(
      `SELECT ${COLUMNS} FROM media_jobs
       WHERE project_id = ? AND asset_id = ? AND operation = ? AND status IN ('queued', 'running')`,
    ).get(projectId, assetId, operation) as MediaJobRow | undefined;
    return row === undefined ? undefined : toRecord(row);
  }

  public listByStatus(status: MediaJobStatusRecord): MediaJobRecord[] {
    const rows = this.#sql(`SELECT ${COLUMNS} FROM media_jobs WHERE status = ? ${QUEUE_ORDER}`).all(
      status,
    ) as unknown as MediaJobRow[];
    return rows.map(toRecord);
  }

  #sql(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (statement === undefined) {
      statement = this.#database.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }
}
