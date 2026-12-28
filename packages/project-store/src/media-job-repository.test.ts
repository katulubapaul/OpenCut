import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { afterEach, describe, expect, it } from "vitest";

import { MediaJobRepository, type MediaJobRecord } from "./media-job-repository.js";
import { getDatabaseSchemaVersion, migrateDatabase } from "./migrations.js";

const directories: string[] = [];

async function openDatabase(targetVersion?: number): Promise<DatabaseSync> {
  const directory = await mkdtemp(join(tmpdir(), "opencut-media-jobs-"));
  directories.push(directory);
  const database = new DatabaseSync(join(directory, "store.sqlite"));
  database.exec("PRAGMA foreign_keys = ON");
  migrateDatabase(database, targetVersion === undefined ? {} : { targetVersion });
  database.exec(
    `INSERT INTO projects (id, schema_version, name, settings_json, created_at, updated_at)
     VALUES ('project-1', 1, 'Lesson', '{}', 't0', 't0')`,
  );
  return database;
}

afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

function queued(jobId: string, overrides: Partial<MediaJobRecord> = {}): MediaJobRecord {
  return {
    jobId,
    projectId: "project-1",
    assetId: "asset-1",
    operation: "proxy",
    status: "queued",
    attempt: 0,
    maxAttempts: 3,
    progressPercent: 0,
    progressPhase: "queued",
    processedDurationUs: null,
    settingsJson: "{}",
    outputJson: null,
    errorCode: null,
    errorMessage: null,
    errorDetailsJson: null,
    cancelRequested: false,
    nextAttemptAt: null,
    createdAt: "2024-01-01T00:00:00.000Z",
    updatedAt: "2024-01-01T00:00:00.000Z",
    startedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

describe("migration 5", () => {
  it("upgrades a version 4 log and allows update_asset_proxy entries", async () => {
    const database = await openDatabase(4);
    database.exec(
      `INSERT INTO project_commands
         (project_id, revision, operation, operation_id, envelope_json, history_cursor, created_at)
       VALUES ('project-1', 0, 'create', 'project-1', NULL, 0, 't0')`,
    );

    migrateDatabase(database, { targetVersion: 5 });

    expect(getDatabaseSchemaVersion(database)).toBe(5);
    expect(database.prepare("SELECT revision, operation FROM project_commands").all()).toEqual([
      { revision: 0, operation: "create" },
    ]);
    const insert = database.prepare(
      `INSERT INTO project_commands
         (project_id, revision, operation, operation_id, envelope_json, history_cursor, created_at)
       VALUES ('project-1', ?, ?, 'op', '{}', 0, 't1')`,
    );
    insert.run(1, "update_asset_proxy");
    expect(() => insert.run(2, "rename")).toThrow();
    database.close();
  });

  it("enforces one active job per asset and operation and status invariants", async () => {
    const database = await openDatabase();
    const jobs = new MediaJobRepository(database);

    jobs.insert(queued("job-1"));
    expect(() => jobs.insert(queued("job-2"))).toThrow();
    jobs.insert(queued("job-3", { operation: "thumbnail" }));
    expect(() => jobs.insert(queued("job-4", { operation: "transcription" as never }))).toThrow();
    expect(() => jobs.insert(queued("job-5", { assetId: "asset-2", status: "failed" }))).toThrow();
    expect(() =>
      jobs.insert(queued("job-6", { assetId: "asset-2", status: "completed" })),
    ).toThrow();

    const failed = {
      ...queued("job-1"),
      status: "failed" as const,
      errorCode: "X",
      errorMessage: "m",
    };
    expect(jobs.update(failed, "queued")).toBe(true);
    // Compare-and-set: the stored status is no longer queued.
    expect(jobs.update({ ...failed, status: "cancelled" }, "queued")).toBe(false);
    jobs.insert(queued("job-2"));
    expect(jobs.findActive("project-1", "asset-1", "proxy")?.jobId).toBe("job-2");
    // Same `created_at`, so insertion order decides.
    expect(jobs.listForProject("project-1").map((job) => job.jobId)).toEqual([
      "job-1",
      "job-3",
      "job-2",
    ]);
    expect(jobs.listByStatus("failed").map((job) => job.jobId)).toEqual(["job-1"]);

    database.prepare("DELETE FROM projects WHERE id = 'project-1'").run();
    expect(jobs.listForProject("project-1")).toEqual([]);
    database.close();
  });

  it("orders jobs by creation time, then insertion order, never by job ID", async () => {
    const database = await openDatabase();
    const jobs = new MediaJobRepository(database);
    jobs.insert(queued("f-proxy", { operation: "proxy" }));
    jobs.insert(queued("a-thumbnail", { operation: "thumbnail" }));
    jobs.insert(queued("c-waveform", { operation: "waveform" }));
    jobs.insert(queued("0-earlier", { assetId: "asset-2", createdAt: "2023-12-31T00:00:00.000Z" }));
    // Updating a job keeps its place.
    const thumbnail = jobs.get("a-thumbnail");
    if (thumbnail === undefined) throw new Error("Expected the thumbnail job.");
    expect(jobs.update({ ...thumbnail, progressPhase: "waiting_to_retry" }, "queued")).toBe(true);

    const expected = ["0-earlier", "f-proxy", "a-thumbnail", "c-waveform"];
    expect(jobs.listForProject("project-1").map((job) => job.jobId)).toEqual(expected);
    expect(jobs.listByStatus("queued").map((job) => job.jobId)).toEqual(expected);
    database.close();
  });
});
