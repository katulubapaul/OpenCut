import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { openProjectStoreDatabase } from "./database.js";
import { getDatabaseSchemaVersion, migrateDatabase } from "./migrations.js";
import {
  ensureProjectDirectories,
  getProjectDirectoryPaths,
  getStoragePaths,
} from "./project-paths.js";
import {
  assertCurrentProjectSchemaVersion,
  CURRENT_DATABASE_SCHEMA_VERSION,
  CURRENT_PROJECT_SCHEMA_VERSION,
  UnsupportedSchemaVersionError,
} from "./schema-version.js";

const temporaryDirectories: string[] = [];

async function makeTemporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "opencut-project-store-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map(async (directory) => {
      await rm(directory, { force: true, recursive: true });
    }),
  );
});

describe("project directory conventions", () => {
  it("creates isolated temporary, proxy, snapshot, and render roots", async () => {
    const dataRoot = await makeTemporaryDirectory();
    const storagePaths = getStoragePaths(dataRoot);
    const projectPaths = getProjectDirectoryPaths(storagePaths, "project-123");

    await ensureProjectDirectories(projectPaths);

    const outputRoots = [
      projectPaths.temporaryRoot,
      projectPaths.proxyRoot,
      projectPaths.snapshotRoot,
      projectPaths.renderOutputRoot,
    ];
    expect(new Set(outputRoots)).toHaveLength(outputRoots.length);
    expect(outputRoots.every((root) => root.startsWith(projectPaths.projectRoot))).toBe(true);
    await Promise.all(outputRoots.map(async (root) => access(root)));
  });

  it.each(["", "../escape", "nested/project", ".", "project id"])(
    "rejects unsafe project id %j",
    (projectId) => {
      expect(() => getProjectDirectoryPaths(getStoragePaths("data"), projectId)).toThrow(TypeError);
    },
  );
});

describe("SQLite migrations", () => {
  it("migrates a new database once and persists project settings", async () => {
    const dataRoot = await makeTemporaryDirectory();
    const firstOpen = await openProjectStoreDatabase(dataRoot);

    expect(getDatabaseSchemaVersion(firstOpen.database)).toBe(CURRENT_DATABASE_SCHEMA_VERSION);
    firstOpen.database
      .prepare(
        `INSERT INTO projects
          (id, schema_version, name, settings_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "project-123",
        CURRENT_PROJECT_SCHEMA_VERSION,
        "Lesson",
        JSON.stringify({ autosaveIntervalMs: 5_000 }),
        "2025-01-01T00:00:00.000Z",
        "2025-01-01T00:00:00.000Z",
      );
    firstOpen.database.close();

    const secondOpen = await openProjectStoreDatabase(dataRoot);
    const persistedProject = secondOpen.database
      .prepare("SELECT name, settings_json FROM projects WHERE id = ?")
      .get("project-123") as { name: string; settings_json: string } | undefined;
    const migrationCount = secondOpen.database
      .prepare("SELECT count(*) AS count FROM schema_migrations")
      .get() as { count: number };

    expect(persistedProject).toEqual({
      name: "Lesson",
      settings_json: JSON.stringify({ autosaveIntervalMs: 5_000 }),
    });
    expect(migrationCount.count).toBe(CURRENT_DATABASE_SCHEMA_VERSION);
    secondOpen.database.close();
  });

  it("upgrades a version 2 database to version 3 with snapshot metadata", async () => {
    const dataRoot = await makeTemporaryDirectory();
    const database = new DatabaseSync(join(dataRoot, "upgrade.sqlite"));
    database.exec("PRAGMA foreign_keys = ON");
    migrateDatabase(database, { targetVersion: 2 });
    expect(getDatabaseSchemaVersion(database)).toBe(2);
    database
      .prepare(
        `INSERT INTO projects (id, schema_version, name, settings_json, created_at, updated_at)
         VALUES ('project-1', 1, 'Lesson', '{}', 't0', 't0')`,
      )
      .run();

    migrateDatabase(database, { targetVersion: 3 });

    expect(getDatabaseSchemaVersion(database)).toBe(3);
    expect(database.prepare("SELECT name FROM projects").all()).toEqual([{ name: "Lesson" }]);
    const insert = database.prepare(
      `INSERT INTO project_snapshots (snapshot_id, project_id, revision, kind, schema_version,
         file_name, checksum, byte_length, created_at)
       VALUES (?, 'project-1', 0, ?, 1, ?, ?, 10, 't1')`,
    );
    insert.run("snap-1", "autosave", "a.snapshot.json", "a".repeat(64));
    expect(() => insert.run("snap-2", "manual", "b.snapshot.json", "a".repeat(64))).toThrow();
    expect(() => insert.run("snap-3", "explicit", "../c.snapshot.json", "a".repeat(64))).toThrow();
    expect(() => insert.run("snap-4", "explicit", "d.snapshot.json", "short")).toThrow();

    database.prepare("DELETE FROM projects WHERE id = 'project-1'").run();
    expect(database.prepare("SELECT count(*) AS count FROM project_snapshots").get()).toEqual({
      count: 0,
    });
    database.close();
  });

  it("upgrades a version 3 database to version 4 and keeps the command log", async () => {
    const dataRoot = await makeTemporaryDirectory();
    const database = new DatabaseSync(join(dataRoot, "upgrade-v4.sqlite"));
    database.exec("PRAGMA foreign_keys = ON");
    migrateDatabase(database, { targetVersion: 3 });
    database.exec(
      `INSERT INTO projects (id, schema_version, name, settings_json, created_at, updated_at)
       VALUES ('project-1', 1, 'Lesson', '{}', 't0', 't0');
       INSERT INTO project_commands
         (project_id, revision, operation, operation_id, envelope_json, history_cursor, created_at)
       VALUES ('project-1', 0, 'create', 'project-1', NULL, 0, 't0');`,
    );
    const insert = database.prepare(
      `INSERT INTO project_commands
         (project_id, revision, operation, operation_id, envelope_json, history_cursor, created_at)
       VALUES ('project-1', ?, ?, 'op', '{"assets":[]}', 0, 't1')`,
    );
    expect(() => insert.run(1, "import_assets")).toThrow();

    migrateDatabase(database, { targetVersion: 4 });

    expect(getDatabaseSchemaVersion(database)).toBe(4);
    expect(database.prepare("SELECT revision, operation FROM project_commands").all()).toEqual([
      { revision: 0, operation: "create" },
    ]);
    const insertV4 = database.prepare(
      `INSERT INTO project_commands
         (project_id, revision, operation, operation_id, envelope_json, history_cursor, created_at)
       VALUES ('project-1', ?, ?, 'op', '{"assets":[]}', 0, 't1')`,
    );
    insertV4.run(1, "import_assets");
    expect(() => insertV4.run(2, "rename")).toThrow();

    database.prepare("DELETE FROM projects WHERE id = 'project-1'").run();
    expect(database.prepare("SELECT count(*) AS count FROM project_commands").get()).toEqual({
      count: 0,
    });
    database.close();
  });

  it("rejects a database created by a newer schema version", async () => {
    const dataRoot = await makeTemporaryDirectory();
    const database = new DatabaseSync(join(dataRoot, "future.sqlite"));
    migrateDatabase(database);
    database.exec(`PRAGMA user_version = ${String(CURRENT_DATABASE_SCHEMA_VERSION + 1)}`);

    expect(() => migrateDatabase(database)).toThrow(UnsupportedSchemaVersionError);
    database.close();
  });
});

describe("project schema checks", () => {
  it("accepts the current project schema version", () => {
    expect(() => assertCurrentProjectSchemaVersion(CURRENT_PROJECT_SCHEMA_VERSION)).not.toThrow();
  });

  it.each([0, -1, 1.5, CURRENT_PROJECT_SCHEMA_VERSION + 1])(
    "rejects unsupported project schema version %s",
    (version) => {
      expect(() => assertCurrentProjectSchemaVersion(version)).toThrow(
        UnsupportedSchemaVersionError,
      );
    },
  );
});
