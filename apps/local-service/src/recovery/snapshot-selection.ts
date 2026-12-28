import { ProjectSnapshotV1Schema, type ProjectSnapshotV1 } from "@opencut/contracts";
import type { SnapshotRecord } from "@opencut/project-store/repository";
import { CURRENT_PROJECT_SCHEMA_VERSION } from "@opencut/project-store/schema-version";
import type {
  ProjectSnapshotStore,
  SnapshotValidationFailure,
} from "@opencut/project-store/snapshots";
import { validateProject } from "@opencut/timeline-core";

/** Why a snapshot was skipped during recovery. File-level reasons come from project-store. */
export type SkippedSnapshotReason =
  SnapshotValidationFailure | "READ_FAILED" | "INVALID_PROJECT_DATA" | "NEWER_THAN_EDIT_LOG";

export interface SkippedSnapshot {
  readonly record: SnapshotRecord;
  readonly reason: SkippedSnapshotReason;
}

export interface SnapshotSelection {
  /** Newest snapshot whose file and Project state validate, or null when none does. */
  readonly selected: {
    readonly record: SnapshotRecord;
    readonly snapshot: ProjectSnapshotV1;
  } | null;
  /** Snapshots newer than the selected one that could not be used, newest first. */
  readonly skipped: readonly SkippedSnapshot[];
}

export interface SnapshotSelectionOptions {
  /**
   * Latest committed revision in the command log. A snapshot claiming a later revision
   * cannot be trusted, because snapshots are written only after their revision commits.
   */
  readonly maxRevision: number;
}

/**
 * Walks a project's snapshots from newest to oldest and returns the first one whose file
 * checksum, header, schema version, and Project state all validate. Snapshots passed over
 * on the way are reported so the Creator can be told which saves were unreadable.
 */
export async function selectNewestValidSnapshot(
  store: ProjectSnapshotStore,
  projectId: string,
  options: SnapshotSelectionOptions,
): Promise<SnapshotSelection> {
  const skipped: SkippedSnapshot[] = [];
  for (const record of store.repository.listForProject(projectId)) {
    if (record.revision > options.maxRevision) {
      skipped.push({ record, reason: "NEWER_THAN_EDIT_LOG" });
      continue;
    }

    let result: Awaited<ReturnType<ProjectSnapshotStore["readSnapshot"]>>;
    try {
      result = await store.readSnapshot(record, CURRENT_PROJECT_SCHEMA_VERSION);
    } catch {
      skipped.push({ record, reason: "READ_FAILED" });
      continue;
    }
    if (!result.valid) {
      skipped.push({ record, reason: result.reason });
      continue;
    }

    const parsed = ProjectSnapshotV1Schema.safeParse(result.file.payload);
    if (
      !parsed.success ||
      parsed.data.schemaVersion !== CURRENT_PROJECT_SCHEMA_VERSION ||
      !validateProject(parsed.data).success
    ) {
      skipped.push({ record, reason: "INVALID_PROJECT_DATA" });
      continue;
    }
    return { selected: { record, snapshot: parsed.data }, skipped };
  }
  return { selected: null, skipped };
}
