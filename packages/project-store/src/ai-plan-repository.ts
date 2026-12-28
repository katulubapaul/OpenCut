import type { DatabaseSync, StatementSync } from "node:sqlite";

/*
 * Storage for AI disclosures and Edit Plans (migration 7). Rows hold validated JSON
 * produced by the local service.
 */

export interface AiDisclosureRow {
  readonly disclosureId: string;
  readonly projectId: string;
  readonly disclosureJson: string;
  readonly usedByPlanId: string | null;
}

export interface AiPlanRow {
  readonly planId: string;
  readonly projectId: string;
  readonly status: string;
  readonly planJson: string;
  readonly stateJson: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface RawPlanRow {
  plan_id: string;
  project_id: string;
  status: string;
  plan_json: string;
  state_json: string;
  created_at: string;
  updated_at: string;
}

const PLAN_COLUMNS = "plan_id, project_id, status, plan_json, state_json, created_at, updated_at";

function toPlan(row: RawPlanRow): AiPlanRow {
  return {
    planId: row.plan_id,
    projectId: row.project_id,
    status: row.status,
    planJson: row.plan_json,
    stateJson: row.state_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class AiPlanRepository {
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

  public insertDisclosure(row: AiDisclosureRow, createdAt: string): void {
    this.#sql(
      `INSERT INTO ai_disclosures (disclosure_id, project_id, disclosure_json, used_by_plan_id, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    ).run(row.disclosureId, row.projectId, row.disclosureJson, row.usedByPlanId, createdAt);
  }

  public getDisclosure(projectId: string, disclosureId: string): AiDisclosureRow | undefined {
    const row = this.#sql(
      `SELECT disclosure_id, project_id, disclosure_json, used_by_plan_id FROM ai_disclosures
       WHERE project_id = ? AND disclosure_id = ?`,
    ).get(projectId, disclosureId) as
      | {
          disclosure_id: string;
          project_id: string;
          disclosure_json: string;
          used_by_plan_id: string | null;
        }
      | undefined;
    return row === undefined
      ? undefined
      : {
          disclosureId: row.disclosure_id,
          projectId: row.project_id,
          disclosureJson: row.disclosure_json,
          usedByPlanId: row.used_by_plan_id,
        };
  }

  /** Marks a disclosure used. Returns false when it was already used. */
  public useDisclosure(disclosureId: string, planId: string, disclosureJson: string): boolean {
    const result = this.#sql(
      `UPDATE ai_disclosures SET used_by_plan_id = ?, disclosure_json = ?
       WHERE disclosure_id = ? AND used_by_plan_id IS NULL`,
    ).run(planId, disclosureJson, disclosureId);
    return Number(result.changes) === 1;
  }

  public hasTransferred(projectId: string, providerId: string): boolean {
    return (
      this.#sql(
        `SELECT 1 FROM external_transfers
         WHERE project_id = ? AND destination_kind = 'ai_provider' AND destination_id = ?`,
      ).get(projectId, providerId) !== undefined
    );
  }

  public recordTransfer(projectId: string, providerId: string, at: string): void {
    this.#sql(
      `INSERT OR IGNORE INTO external_transfers
         (project_id, destination_kind, destination_id, first_transfer_at)
       VALUES (?, 'ai_provider', ?, ?)`,
    ).run(projectId, providerId, at);
  }

  public insertPlan(row: AiPlanRow): void {
    this.#sql(`INSERT INTO ai_plans (${PLAN_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?)`).run(
      row.planId,
      row.projectId,
      row.status,
      row.planJson,
      row.stateJson,
      row.createdAt,
      row.updatedAt,
    );
  }

  public updatePlan(row: AiPlanRow): void {
    this.#sql(
      `UPDATE ai_plans SET status = ?, plan_json = ?, state_json = ?, updated_at = ? WHERE plan_id = ?`,
    ).run(row.status, row.planJson, row.stateJson, row.updatedAt, row.planId);
  }

  public getPlan(projectId: string, planId: string): AiPlanRow | undefined {
    const row = this.#sql(
      `SELECT ${PLAN_COLUMNS} FROM ai_plans WHERE project_id = ? AND plan_id = ?`,
    ).get(projectId, planId) as RawPlanRow | undefined;
    return row === undefined ? undefined : toPlan(row);
  }

  public listPlans(projectId: string): AiPlanRow[] {
    return (
      this.#sql(
        `SELECT ${PLAN_COLUMNS} FROM ai_plans WHERE project_id = ? ORDER BY created_at, rowid`,
      ).all(projectId) as unknown as RawPlanRow[]
    ).map(toPlan);
  }

  public listDrafts(): AiPlanRow[] {
    return (
      this.#sql(
        `SELECT ${PLAN_COLUMNS} FROM ai_plans WHERE status = 'draft' ORDER BY created_at, rowid`,
      ).all() as unknown as RawPlanRow[]
    ).map(toPlan);
  }
}
