import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";

const PROJECT_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,127})$/;

export interface StoragePaths {
  readonly dataRoot: string;
  readonly databaseFile: string;
  readonly projectsRoot: string;
}

export interface ProjectDirectoryPaths {
  readonly projectRoot: string;
  readonly temporaryRoot: string;
  readonly proxyRoot: string;
  readonly snapshotRoot: string;
  readonly renderOutputRoot: string;
}

export function getStoragePaths(dataRoot: string): StoragePaths {
  const normalizedRoot = resolve(dataRoot);

  return {
    dataRoot: normalizedRoot,
    databaseFile: resolve(normalizedRoot, "opencut.sqlite"),
    projectsRoot: resolve(normalizedRoot, "projects"),
  };
}

export function getProjectDirectoryPaths(
  storagePaths: StoragePaths,
  projectId: string,
): ProjectDirectoryPaths {
  if (!PROJECT_ID_PATTERN.test(projectId)) {
    throw new TypeError(
      "projectId must contain only letters, numbers, underscores, or hyphens and must not exceed 128 characters",
    );
  }

  const projectRoot = resolve(storagePaths.projectsRoot, projectId);

  return {
    projectRoot,
    temporaryRoot: resolve(projectRoot, "temporary"),
    proxyRoot: resolve(projectRoot, "proxies"),
    snapshotRoot: resolve(projectRoot, "snapshots"),
    renderOutputRoot: resolve(projectRoot, "renders"),
  };
}

export async function ensureStorageDirectories(storagePaths: StoragePaths): Promise<void> {
  await mkdir(storagePaths.projectsRoot, { recursive: true });
}

export async function ensureProjectDirectories(projectPaths: ProjectDirectoryPaths): Promise<void> {
  await Promise.all([
    mkdir(projectPaths.temporaryRoot, { recursive: true }),
    mkdir(projectPaths.proxyRoot, { recursive: true }),
    mkdir(projectPaths.snapshotRoot, { recursive: true }),
    mkdir(projectPaths.renderOutputRoot, { recursive: true }),
  ]);
}
