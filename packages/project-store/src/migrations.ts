import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import {
  CURRENT_DATABASE_SCHEMA_VERSION,
  UnsupportedSchemaVersionError,
} from "./schema-version.js";

interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

interface AppliedMigrationRow {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
}

const migrations: readonly Migration[] = [
  {
    version: 1,
    name: "initialize_project_store",
    sql: `
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
        name TEXT NOT NULL,
        settings_json TEXT NOT NULL CHECK (json_valid(settings_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
    `,
  },
  {
    version: 2,
    name: "project_commands_history_idempotency_outbox",
    sql: `
      -- Authoritative current state of each Project. One row per project.
      CREATE TABLE project_heads (
        project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL CHECK (revision >= 0),
        snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
        saved_revision INTEGER CHECK (saved_revision IS NULL OR saved_revision >= 0),
        saved_at TEXT,
        CHECK ((saved_revision IS NULL) = (saved_at IS NULL))
      ) STRICT;

      -- Append-only log of every operation that produced a Project revision.
      CREATE TABLE project_commands (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL CHECK (revision >= 0),
        operation TEXT NOT NULL CHECK (operation IN ('create', 'command', 'undo', 'redo')),
        operation_id TEXT NOT NULL,
        envelope_json TEXT CHECK (envelope_json IS NULL OR json_valid(envelope_json)),
        history_cursor INTEGER NOT NULL CHECK (history_cursor >= 0),
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, revision)
      ) STRICT;

      -- Editable state at each Edit History cursor position, used by undo and redo.
      CREATE TABLE project_history_checkpoints (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        position INTEGER NOT NULL CHECK (position >= 0),
        snapshot_json TEXT NOT NULL CHECK (json_valid(snapshot_json)),
        PRIMARY KEY (project_id, position)
      ) STRICT;

      -- Responses of completed mutating requests, replayed for retries with the same key.
      CREATE TABLE idempotency_records (
        scope TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        response_status INTEGER NOT NULL,
        response_json TEXT NOT NULL CHECK (json_valid(response_json)),
        created_at TEXT NOT NULL,
        PRIMARY KEY (scope, idempotency_key)
      ) STRICT;
      CREATE INDEX idempotency_records_created_at ON idempotency_records (created_at);

      -- Events written in the same transaction as the change they describe.
      CREATE TABLE outbox_events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        project_id TEXT NOT NULL,
        event_json TEXT NOT NULL CHECK (json_valid(event_json)),
        created_at TEXT NOT NULL,
        published_at TEXT
      ) STRICT;
      CREATE INDEX outbox_events_unpublished ON outbox_events (sequence) WHERE published_at IS NULL;
      CREATE INDEX outbox_events_published_at ON outbox_events (published_at)
        WHERE published_at IS NOT NULL;
    `,
  },
  {
    version: 3,
    name: "project_snapshots",
    sql: `
      -- Metadata of checksummed snapshot files in each project's snapshot root. A row is
      -- written only after its file has been completely written and renamed into place.
      CREATE TABLE project_snapshots (
        snapshot_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL CHECK (revision >= 0),
        kind TEXT NOT NULL CHECK (kind IN ('autosave', 'explicit')),
        schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
        file_name TEXT NOT NULL CHECK (length(file_name) > 0 AND instr(file_name, '/') = 0
          AND instr(file_name, '\\') = 0),
        checksum TEXT NOT NULL CHECK (length(checksum) = 64),
        byte_length INTEGER NOT NULL CHECK (byte_length > 0),
        created_at TEXT NOT NULL,
        UNIQUE (project_id, file_name)
      ) STRICT;
      CREATE INDEX project_snapshots_newest
        ON project_snapshots (project_id, revision DESC, created_at DESC, snapshot_id DESC);
    `,
  },
  {
    version: 4,
    name: "project_commands_import_assets",
    sql: `
      -- Source Asset imports create a Project revision outside the Edit History. They are
      -- logged as 'import_assets' with the registered asset records in envelope_json so
      -- the command log stays complete. SQLite cannot alter a CHECK, so rebuild the table.
      CREATE TABLE project_commands_v4 (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL CHECK (revision >= 0),
        operation TEXT NOT NULL
          CHECK (operation IN ('create', 'command', 'undo', 'redo', 'import_assets')),
        operation_id TEXT NOT NULL,
        envelope_json TEXT CHECK (envelope_json IS NULL OR json_valid(envelope_json)),
        history_cursor INTEGER NOT NULL CHECK (history_cursor >= 0),
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, revision)
      ) STRICT;
      INSERT INTO project_commands_v4
        (project_id, revision, operation, operation_id, envelope_json, history_cursor, created_at)
      SELECT project_id, revision, operation, operation_id, envelope_json, history_cursor,
             created_at
      FROM project_commands;
      DROP TABLE project_commands;
      ALTER TABLE project_commands_v4 RENAME TO project_commands;
    `,
  },
  {
    version: 5,
    name: "media_jobs",
    sql: `
      -- Persistent queue of background media jobs (Proxy Media, thumbnails, waveforms, and
      -- audio extraction). Outputs live in the project's proxy or temporary root; rows
      -- hold their descriptors and the redacted failure of the latest attempt.
      CREATE TABLE media_jobs (
        job_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        asset_id TEXT NOT NULL,
        operation TEXT NOT NULL
          CHECK (operation IN ('proxy', 'thumbnail', 'waveform', 'audio_extraction')),
        status TEXT NOT NULL
          CHECK (status IN ('queued', 'running', 'completed', 'failed', 'cancelled')),
        attempt INTEGER NOT NULL CHECK (attempt >= 0),
        max_attempts INTEGER NOT NULL CHECK (max_attempts >= 1),
        progress_percent REAL NOT NULL CHECK (progress_percent >= 0 AND progress_percent <= 100),
        progress_phase TEXT NOT NULL CHECK (length(progress_phase) > 0),
        processed_duration_us INTEGER
          CHECK (processed_duration_us IS NULL OR processed_duration_us >= 0),
        settings_json TEXT NOT NULL CHECK (json_valid(settings_json)),
        output_json TEXT CHECK (output_json IS NULL OR json_valid(output_json)),
        error_code TEXT CHECK (error_code IS NULL OR length(error_code) > 0),
        error_message TEXT CHECK (error_message IS NULL OR length(error_message) > 0),
        error_details_json TEXT
          CHECK (error_details_json IS NULL OR json_valid(error_details_json)),
        cancel_requested INTEGER NOT NULL DEFAULT 0 CHECK (cancel_requested IN (0, 1)),
        next_attempt_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        started_at TEXT,
        finished_at TEXT,
        CHECK ((status = 'completed') = (output_json IS NOT NULL)),
        CHECK ((error_code IS NULL) = (error_message IS NULL)),
        CHECK (status = 'queued' OR next_attempt_at IS NULL),
        CHECK (status <> 'failed' OR error_code IS NOT NULL)
      ) STRICT;
      CREATE INDEX media_jobs_project ON media_jobs (project_id, created_at, job_id);
      CREATE INDEX media_jobs_runnable ON media_jobs (created_at, job_id) WHERE status = 'queued';
      CREATE INDEX media_jobs_running ON media_jobs (job_id) WHERE status = 'running';
      -- At most one queued or running job per asset and operation.
      CREATE UNIQUE INDEX media_jobs_active ON media_jobs (project_id, asset_id, operation)
        WHERE status IN ('queued', 'running');

      -- A completed proxy job records its Proxy Media descriptor on the Source Asset in a
      -- new Project revision, logged as 'update_asset_proxy' with envelope
      -- {"assetId": ..., "proxy": ...}. Rebuild the table to extend the CHECK.
      CREATE TABLE project_commands_v5 (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL CHECK (revision >= 0),
        operation TEXT NOT NULL CHECK (operation IN
          ('create', 'command', 'undo', 'redo', 'import_assets', 'update_asset_proxy')),
        operation_id TEXT NOT NULL,
        envelope_json TEXT CHECK (envelope_json IS NULL OR json_valid(envelope_json)),
        history_cursor INTEGER NOT NULL CHECK (history_cursor >= 0),
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, revision)
      ) STRICT;
      INSERT INTO project_commands_v5
        (project_id, revision, operation, operation_id, envelope_json, history_cursor, created_at)
      SELECT project_id, revision, operation, operation_id, envelope_json, history_cursor,
             created_at
      FROM project_commands;
      DROP TABLE project_commands;
      ALTER TABLE project_commands_v5 RENAME TO project_commands;
    `,
  },
  {
    version: 6,
    name: "transcriptions",
    sql: `
      -- One record per Creator approval to send audio ranges of one asset to one
      -- transcription provider. A record authorizes exactly one transcription.
      CREATE TABLE transcription_consents (
        consent_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        consent_json TEXT NOT NULL CHECK (json_valid(consent_json)),
        used_by_transcription_id TEXT,
        created_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX transcription_consents_project ON transcription_consents (project_id, created_at);

      -- Destinations that have received content of a Project, for first-transfer notices.
      CREATE TABLE external_transfers (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        destination_kind TEXT NOT NULL CHECK (destination_kind IN ('transcription_provider')),
        destination_id TEXT NOT NULL,
        first_transfer_at TEXT NOT NULL,
        PRIMARY KEY (project_id, destination_kind, destination_id)
      ) STRICT;

      CREATE TABLE transcriptions (
        transcription_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN
          ('queued', 'extracting_audio', 'transcribing', 'completed', 'partial', 'failed')),
        transcription_json TEXT NOT NULL CHECK (json_valid(transcription_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX transcriptions_project ON transcriptions (project_id, created_at);
      CREATE INDEX transcriptions_active ON transcriptions (status)
        WHERE status IN ('queued', 'extracting_audio', 'transcribing');

      -- Transcription results are stored on the Project outside the Edit History, logged as
      -- 'update_transcript' with envelope {"transcript": Transcript}.
      CREATE TABLE project_commands_v6 (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        revision INTEGER NOT NULL CHECK (revision >= 0),
        operation TEXT NOT NULL CHECK (operation IN
          ('create', 'command', 'undo', 'redo', 'import_assets', 'update_asset_proxy',
           'update_transcript')),
        operation_id TEXT NOT NULL,
        envelope_json TEXT CHECK (envelope_json IS NULL OR json_valid(envelope_json)),
        history_cursor INTEGER NOT NULL CHECK (history_cursor >= 0),
        created_at TEXT NOT NULL,
        PRIMARY KEY (project_id, revision)
      ) STRICT;
      INSERT INTO project_commands_v6
        (project_id, revision, operation, operation_id, envelope_json, history_cursor, created_at)
      SELECT project_id, revision, operation, operation_id, envelope_json, history_cursor,
             created_at
      FROM project_commands;
      DROP TABLE project_commands;
      ALTER TABLE project_commands_v6 RENAME TO project_commands;
    `,
  },
  {
    version: 7,
    name: "ai_plans",
    sql: `
      -- The Creator's approval to send a specific planning context to an AI provider.
      CREATE TABLE ai_disclosures (
        disclosure_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        disclosure_json TEXT NOT NULL CHECK (json_valid(disclosure_json)),
        used_by_plan_id TEXT,
        created_at TEXT NOT NULL
      ) STRICT;

      -- Edit Plans. plan_json is the public plan; state_json holds the compiled
      -- operations and the revision they apply to.
      CREATE TABLE ai_plans (
        plan_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN
          ('draft', 'ready', 'partially_applied', 'applied', 'cancelled', 'failed')),
        plan_json TEXT NOT NULL CHECK (json_valid(plan_json)),
        state_json TEXT NOT NULL CHECK (json_valid(state_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX ai_plans_project ON ai_plans (project_id, created_at);
      CREATE INDEX ai_plans_draft ON ai_plans (status) WHERE status = 'draft';

      -- First-transfer records now also cover AI providers.
      CREATE TABLE external_transfers_v7 (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        destination_kind TEXT NOT NULL
          CHECK (destination_kind IN ('transcription_provider', 'ai_provider')),
        destination_id TEXT NOT NULL,
        first_transfer_at TEXT NOT NULL,
        PRIMARY KEY (project_id, destination_kind, destination_id)
      ) STRICT;
      INSERT INTO external_transfers_v7 SELECT * FROM external_transfers;
      DROP TABLE external_transfers;
      ALTER TABLE external_transfers_v7 RENAME TO external_transfers;
    `,
  },
  {
    version: 8,
    name: "mcp_servers",
    sql: `
      -- Configured MCP Servers. server_json holds the public record: transport settings
      -- with secret references only, never Credential values.
      CREATE TABLE mcp_servers (
        server_id TEXT PRIMARY KEY,
        server_json TEXT NOT NULL CHECK (json_valid(server_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;

      -- Per-Project consent. A missing row means access was never granted.
      CREATE TABLE mcp_project_consents (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        server_id TEXT NOT NULL REFERENCES mcp_servers(server_id) ON DELETE CASCADE,
        status TEXT NOT NULL CHECK (status IN ('granted', 'revoked')),
        decided_at TEXT NOT NULL,
        PRIMARY KEY (project_id, server_id)
      ) STRICT;

      -- First-transfer records now also cover MCP Servers.
      CREATE TABLE external_transfers_v8 (
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        destination_kind TEXT NOT NULL
          CHECK (destination_kind IN ('transcription_provider', 'ai_provider', 'mcp_server')),
        destination_id TEXT NOT NULL,
        first_transfer_at TEXT NOT NULL,
        PRIMARY KEY (project_id, destination_kind, destination_id)
      ) STRICT;
      INSERT INTO external_transfers_v8 SELECT * FROM external_transfers;
      DROP TABLE external_transfers;
      ALTER TABLE external_transfers_v8 RENAME TO external_transfers;
    `,
  },
  {
    version: 9,
    name: "mcp_tool_calls",
    sql: `
      -- Tool Calls and their history. record_json is the public, redacted record; inputs
      -- that contain a Credential are refused, so it never holds one. server_id has no
      -- foreign key so the history outlives a removed server.
      CREATE TABLE mcp_tool_calls (
        call_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        server_id TEXT NOT NULL,
        plan_id TEXT,
        status TEXT NOT NULL,
        record_json TEXT NOT NULL CHECK (json_valid(record_json)),
        -- Idempotency key of the approve or deny request, so a retry gets the same answer.
        decision_key TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX mcp_tool_calls_project ON mcp_tool_calls (project_id, created_at);
      CREATE INDEX mcp_tool_calls_status ON mcp_tool_calls (status);
    `,
  },
  {
    version: 10,
    name: "render_jobs",
    sql: `
      -- Render Jobs. graph_json is the render graph compiled when the job was created, so
      -- the job renders the pinned revision even if the Project changes afterwards.
      CREATE TABLE render_jobs (
        job_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        status TEXT NOT NULL,
        job_json TEXT NOT NULL CHECK (json_valid(job_json)),
        graph_json TEXT NOT NULL CHECK (json_valid(graph_json)),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      ) STRICT;
      CREATE INDEX render_jobs_project ON render_jobs (project_id, created_at);
      CREATE INDEX render_jobs_status ON render_jobs (status);
    `,
  },
  {
    version: 11,
    name: "project_trash",
    sql: `
      -- When a Project was moved to the trash. Trashed Projects are hidden from the list
      -- and cannot be opened or changed until they are restored.
      ALTER TABLE projects ADD COLUMN trashed_at TEXT;
      CREATE INDEX projects_trashed ON projects (trashed_at) WHERE trashed_at IS NOT NULL;
    `,
  },
];

function checksum(migration: Migration): string {
  return createHash("sha256")
    .update(`${String(migration.version)}\n${migration.name}\n${migration.sql}`)
    .digest("hex");
}

function readUserVersion(database: DatabaseSync): number {
  const row = database.prepare("PRAGMA user_version").get() as { user_version: number } | undefined;
  return row?.user_version ?? 0;
}

function readAppliedMigrations(database: DatabaseSync): readonly AppliedMigrationRow[] {
  return database
    .prepare("SELECT version, name, checksum FROM schema_migrations ORDER BY version")
    .all() as unknown as readonly AppliedMigrationRow[];
}

function validateMigrationHistory(
  applied: readonly AppliedMigrationRow[],
  userVersion: number,
): void {
  const latestAppliedVersion = applied.at(-1)?.version ?? 0;

  if (
    userVersion > CURRENT_DATABASE_SCHEMA_VERSION ||
    latestAppliedVersion > CURRENT_DATABASE_SCHEMA_VERSION
  ) {
    throw new UnsupportedSchemaVersionError(
      "database",
      Math.max(userVersion, latestAppliedVersion),
      CURRENT_DATABASE_SCHEMA_VERSION,
    );
  }

  if (userVersion !== latestAppliedVersion) {
    throw new Error(
      `Database schema metadata is inconsistent: PRAGMA user_version is ${String(userVersion)}, but the migration ledger is at ${String(latestAppliedVersion)}`,
    );
  }

  for (const [index, appliedMigration] of applied.entries()) {
    const expected = migrations[index];
    if (
      expected === undefined ||
      appliedMigration.version !== expected.version ||
      appliedMigration.name !== expected.name ||
      appliedMigration.checksum !== checksum(expected)
    ) {
      throw new Error(
        `Database migration history is invalid at version ${String(appliedMigration.version)}`,
      );
    }
  }
}

export function getDatabaseSchemaVersion(database: DatabaseSync): number {
  return readUserVersion(database);
}

export interface MigrateDatabaseOptions {
  /**
   * Stops after this version instead of the current one. Used to build older databases
   * when testing upgrades.
   */
  readonly targetVersion?: number;
}

export function migrateDatabase(
  database: DatabaseSync,
  options: MigrateDatabaseOptions = {},
): void {
  const targetVersion = options.targetVersion ?? CURRENT_DATABASE_SCHEMA_VERSION;
  if (
    !Number.isSafeInteger(targetVersion) ||
    targetVersion < 1 ||
    targetVersion > CURRENT_DATABASE_SCHEMA_VERSION
  ) {
    throw new RangeError(
      `targetVersion must be between 1 and ${String(CURRENT_DATABASE_SCHEMA_VERSION)}.`,
    );
  }
  let transactionStarted = false;

  try {
    database.exec("BEGIN IMMEDIATE");
    transactionStarted = true;
    database.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL
      ) STRICT;
    `);

    const applied = readAppliedMigrations(database);
    const userVersion = readUserVersion(database);
    validateMigrationHistory(applied, userVersion);

    const insertMigration = database.prepare(`
      INSERT INTO schema_migrations (version, name, checksum, applied_at)
      VALUES (?, ?, ?, ?)
    `);

    for (const migration of migrations) {
      if (migration.version <= userVersion || migration.version > targetVersion) {
        continue;
      }

      database.exec(migration.sql);
      insertMigration.run(
        migration.version,
        migration.name,
        checksum(migration),
        new Date().toISOString(),
      );
      database.exec(`PRAGMA user_version = ${String(migration.version)}`);
    }

    database.exec("COMMIT");
    transactionStarted = false;
  } catch (error) {
    if (transactionStarted) {
      database.exec("ROLLBACK");
    }
    throw error;
  }
}
