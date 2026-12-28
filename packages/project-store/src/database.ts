import { DatabaseSync } from "node:sqlite";

import { migrateDatabase } from "./migrations.js";
import { ensureStorageDirectories, getStoragePaths, type StoragePaths } from "./project-paths.js";

export interface ProjectStoreDatabase {
  readonly database: DatabaseSync;
  readonly paths: StoragePaths;
}

export async function openProjectStoreDatabase(dataRoot: string): Promise<ProjectStoreDatabase> {
  const paths = getStoragePaths(dataRoot);
  await ensureStorageDirectories(paths);

  const database = new DatabaseSync(paths.databaseFile);
  try {
    database.exec("PRAGMA foreign_keys = ON");
    database.exec("PRAGMA busy_timeout = 5000");
    database.exec("PRAGMA journal_mode = WAL");
    migrateDatabase(database);
    return { database, paths };
  } catch (error) {
    database.close();
    throw error;
  }
}
