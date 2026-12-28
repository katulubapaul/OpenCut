import type { DatabaseSync, StatementSync } from "node:sqlite";

/* Storage for MCP Server records and per-Project consent (migration 8). */

export interface McpServerRow {
  readonly serverId: string;
  readonly serverJson: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface McpConsentRow {
  readonly projectId: string;
  readonly serverId: string;
  readonly status: "granted" | "revoked";
  readonly decidedAt: string;
}

export interface ToolCallRow {
  readonly callId: string;
  readonly projectId: string;
  readonly serverId: string;
  readonly planId: string | null;
  readonly status: string;
  readonly recordJson: string;
  readonly decisionKey: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface RawToolCallRow {
  call_id: string;
  project_id: string;
  server_id: string;
  plan_id: string | null;
  status: string;
  record_json: string;
  decision_key: string | null;
  created_at: string;
  updated_at: string;
}

const TOOL_CALL_COLUMNS =
  "call_id, project_id, server_id, plan_id, status, record_json, decision_key, created_at, updated_at";

function toolCallRow(row: RawToolCallRow): ToolCallRow {
  return {
    callId: row.call_id,
    projectId: row.project_id,
    serverId: row.server_id,
    planId: row.plan_id,
    status: row.status,
    recordJson: row.record_json,
    decisionKey: row.decision_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class McpRepository {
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

  public insertServer(row: McpServerRow): void {
    this.#sql(
      `INSERT INTO mcp_servers (server_id, server_json, created_at, updated_at) VALUES (?, ?, ?, ?)`,
    ).run(row.serverId, row.serverJson, row.createdAt, row.updatedAt);
  }

  public updateServer(row: McpServerRow): void {
    this.#sql(`UPDATE mcp_servers SET server_json = ?, updated_at = ? WHERE server_id = ?`).run(
      row.serverJson,
      row.updatedAt,
      row.serverId,
    );
  }

  public deleteServer(serverId: string): boolean {
    return (
      Number(this.#sql(`DELETE FROM mcp_servers WHERE server_id = ?`).run(serverId).changes) === 1
    );
  }

  public getServer(serverId: string): McpServerRow | undefined {
    const row = this.#sql(
      `SELECT server_id, server_json, created_at, updated_at FROM mcp_servers WHERE server_id = ?`,
    ).get(serverId) as
      | { server_id: string; server_json: string; created_at: string; updated_at: string }
      | undefined;
    return row === undefined
      ? undefined
      : {
          serverId: row.server_id,
          serverJson: row.server_json,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };
  }

  public listServers(): McpServerRow[] {
    return (
      this.#sql(
        `SELECT server_id, server_json, created_at, updated_at FROM mcp_servers ORDER BY created_at, rowid`,
      ).all() as {
        server_id: string;
        server_json: string;
        created_at: string;
        updated_at: string;
      }[]
    ).map((row) => ({
      serverId: row.server_id,
      serverJson: row.server_json,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  public setConsent(row: McpConsentRow): void {
    this.#sql(
      `INSERT INTO mcp_project_consents (project_id, server_id, status, decided_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (project_id, server_id) DO UPDATE SET status = excluded.status, decided_at = excluded.decided_at`,
    ).run(row.projectId, row.serverId, row.status, row.decidedAt);
  }

  public getConsent(projectId: string, serverId: string): McpConsentRow | undefined {
    const row = this.#sql(
      `SELECT project_id, server_id, status, decided_at FROM mcp_project_consents WHERE project_id = ? AND server_id = ?`,
    ).get(projectId, serverId) as
      | { project_id: string; server_id: string; status: "granted" | "revoked"; decided_at: string }
      | undefined;
    return row === undefined
      ? undefined
      : {
          projectId: row.project_id,
          serverId: row.server_id,
          status: row.status,
          decidedAt: row.decided_at,
        };
  }

  public hasTransferred(projectId: string, serverId: string): boolean {
    return (
      this.#sql(
        `SELECT 1 FROM external_transfers
         WHERE project_id = ? AND destination_kind = 'mcp_server' AND destination_id = ?`,
      ).get(projectId, serverId) !== undefined
    );
  }

  public recordTransfer(projectId: string, serverId: string, at: string): void {
    this.#sql(
      `INSERT OR IGNORE INTO external_transfers
         (project_id, destination_kind, destination_id, first_transfer_at)
       VALUES (?, 'mcp_server', ?, ?)`,
    ).run(projectId, serverId, at);
  }

  public insertToolCall(row: ToolCallRow): void {
    this.#sql(
      `INSERT INTO mcp_tool_calls (${TOOL_CALL_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.callId,
      row.projectId,
      row.serverId,
      row.planId,
      row.status,
      row.recordJson,
      row.decisionKey,
      row.createdAt,
      row.updatedAt,
    );
  }

  public updateToolCall(row: ToolCallRow): void {
    this.#sql(
      `UPDATE mcp_tool_calls SET status = ?, record_json = ?, decision_key = ?, updated_at = ? WHERE call_id = ?`,
    ).run(row.status, row.recordJson, row.decisionKey, row.updatedAt, row.callId);
  }

  public getToolCall(callId: string): ToolCallRow | undefined {
    const row = this.#sql(`SELECT ${TOOL_CALL_COLUMNS} FROM mcp_tool_calls WHERE call_id = ?`).get(
      callId,
    ) as RawToolCallRow | undefined;
    return row === undefined ? undefined : toolCallRow(row);
  }

  public listToolCalls(projectId: string): ToolCallRow[] {
    return (
      this.#sql(
        `SELECT ${TOOL_CALL_COLUMNS} FROM mcp_tool_calls WHERE project_id = ? ORDER BY created_at, rowid`,
      ).all(projectId) as unknown as RawToolCallRow[]
    ).map(toolCallRow);
  }

  public listToolCallsForPlan(projectId: string, planId: string): ToolCallRow[] {
    return (
      this.#sql(
        `SELECT ${TOOL_CALL_COLUMNS} FROM mcp_tool_calls WHERE project_id = ? AND plan_id = ? ORDER BY created_at, rowid`,
      ).all(projectId, planId) as unknown as RawToolCallRow[]
    ).map(toolCallRow);
  }

  /** Calls not yet in a final state, in every Project. */
  public listOpenToolCalls(): ToolCallRow[] {
    return (
      this.#sql(
        `SELECT ${TOOL_CALL_COLUMNS} FROM mcp_tool_calls
         WHERE status IN ('proposed', 'awaiting_approval', 'approved', 'running')
         ORDER BY created_at, rowid`,
      ).all() as unknown as RawToolCallRow[]
    ).map(toolCallRow);
  }
}
