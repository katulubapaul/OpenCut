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
}
