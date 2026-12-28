import type { DatabaseSync, StatementSync } from "node:sqlite";

/* Storage for Render Jobs (migration 10). */

export interface RenderJobRow {
  readonly jobId: string;
  readonly projectId: string;
  readonly status: string;
  readonly jobJson: string;
  readonly graphJson: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface RawRow {
  job_id: string;
  project_id: string;
  status: string;
  job_json: string;
  graph_json: string;
  created_at: string;
  updated_at: string;
}

const COLUMNS = "job_id, project_id, status, job_json, graph_json, created_at, updated_at";

function toRow(row: RawRow): RenderJobRow {
  return {
    jobId: row.job_id,
    projectId: row.project_id,
    status: row.status,
    jobJson: row.job_json,
    graphJson: row.graph_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class RenderJobRepository {
  readonly #database: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();

  public constructor(database: DatabaseSync) {
    this.#database = database;
  }

  #sql(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (statement === undefined) {
      statement = this.#database.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  public insert(row: RenderJobRow): void {
    this.#sql(`INSERT INTO render_jobs (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      row.jobId,
      row.projectId,
      row.status,
      row.jobJson,
      row.graphJson,
      row.createdAt,
      row.updatedAt,
    );
  }

  public update(jobId: string, status: string, jobJson: string, updatedAt: string): void {
    this.#sql(
      `UPDATE render_jobs SET status = ?, job_json = ?, updated_at = ? WHERE job_id = ?`,
    ).run(status, jobJson, updatedAt, jobId);
  }

  public get(jobId: string): RenderJobRow | undefined {
    const row = this.#sql(`SELECT ${COLUMNS} FROM render_jobs WHERE job_id = ?`).get(jobId) as
      RawRow | undefined;
    return row === undefined ? undefined : toRow(row);
  }

  public list(projectId: string): RenderJobRow[] {
    return (
      this.#sql(
        `SELECT ${COLUMNS} FROM render_jobs WHERE project_id = ? ORDER BY created_at, rowid`,
      ).all(projectId) as unknown as RawRow[]
    ).map(toRow);
  }

  /** Jobs with one of the statuses, oldest first, in every Project. */
  public listByStatus(statuses: readonly string[]): RenderJobRow[] {
    if (statuses.length === 0) return [];
    const marks = statuses.map(() => "?").join(", ");
    return (
      this.#sql(
        `SELECT ${COLUMNS} FROM render_jobs WHERE status IN (${marks}) ORDER BY created_at, rowid`,
      ).all(...statuses) as unknown as RawRow[]
    ).map(toRow);
  }
}
