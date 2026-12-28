import type { ProjectSnapshotV1 } from "@opencut/contracts";
import type { SnapshotRecord } from "@opencut/project-store/repository";
import type { ProjectSnapshotStore, SnapshotKind } from "@opencut/project-store/snapshots";

import { SERVICE_ERROR_CODES, ServiceError, isServiceError } from "../errors.js";

/**
 * Stable, path-free code for a failed snapshot write. It appears in autosave status events
 * and save errors, so it must never carry filesystem paths or raw error messages.
 */
export function snapshotFailureCode(error: unknown): string {
  if (isServiceError(error)) return error.code;
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  switch (code) {
    case "ENOSPC":
    case "EDQUOT":
      return SERVICE_ERROR_CODES.storageFull;
    case "EACCES":
    case "EPERM":
    case "EROFS":
      return SERVICE_ERROR_CODES.storagePermissionDenied;
    default:
      return SERVICE_ERROR_CODES.snapshotWriteFailed;
  }
}

/** Client-safe error for an explicit save whose snapshot file could not be written. */
export function snapshotWriteError(error: unknown, currentRevision: number): ServiceError {
  const code = snapshotFailureCode(error);
  if (code === SERVICE_ERROR_CODES.storageFull) {
    return new ServiceError(
      507,
      code,
      "The project could not be saved because the disk is full. Your edits are kept; free some space and save again.",
      { currentRevision },
    );
  }
  if (code === SERVICE_ERROR_CODES.storagePermissionDenied) {
    return new ServiceError(
      500,
      code,
      "The project could not be saved because OpenCut cannot write to its project folder. Your edits are kept.",
      { currentRevision },
    );
  }
  return new ServiceError(
    500,
    SERVICE_ERROR_CODES.snapshotWriteFailed,
    "The project snapshot could not be written. Your edits are kept; try saving again.",
    { currentRevision },
  );
}

/** Atomically writes a snapshot file of `head`. The caller records it in its transaction. */
export function writeProjectSnapshotFile(
  store: ProjectSnapshotStore,
  head: ProjectSnapshotV1,
  kind: SnapshotKind,
  snapshotId: string,
  createdAt: string,
): Promise<SnapshotRecord> {
  return store.writeFile(
    {
      snapshotId,
      schemaVersion: head.schemaVersion,
      projectId: head.projectId,
      revision: head.revision,
      createdAt,
      kind,
    },
    head,
  );
}
