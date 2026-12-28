import type { SnapshotKind } from "./snapshot-file.js";

export interface RetentionCandidate {
  readonly snapshotId: string;
  readonly kind: SnapshotKind;
  readonly revision: number;
  readonly createdAt: string;
}

export interface SnapshotRetentionPolicy {
  /** Number of most recent autosaves to keep. Must be at least 1. */
  readonly retainAutosaves: number;
  /** Newest snapshot whose file validated, or null when none did. It is always kept. */
  readonly newestValidSnapshotId: string | null;
}

export interface SnapshotRetentionPlan {
  readonly keep: readonly string[];
  readonly remove: readonly string[];
}

/**
 * Orders snapshots newest first: higher revision, then later creation time, then snapshot ID
 * so the order is total. Revisions grow with every change, including undo and redo.
 */
export function compareSnapshotsNewestFirst(a: RetentionCandidate, b: RetentionCandidate): number {
  if (a.revision !== b.revision) return b.revision - a.revision;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  if (a.snapshotId === b.snapshotId) return 0;
  return a.snapshotId < b.snapshotId ? 1 : -1;
}

/**
 * Chooses which snapshots of one project to delete. Explicit-save snapshots, the newest
 * `retainAutosaves` autosaves, and the newest valid snapshot are kept; every other autosave
 * is removed. Both lists follow newest-first order.
 */
export function planSnapshotRetention(
  candidates: readonly RetentionCandidate[],
  policy: SnapshotRetentionPolicy,
): SnapshotRetentionPlan {
  if (!Number.isSafeInteger(policy.retainAutosaves) || policy.retainAutosaves < 1) {
    throw new RangeError("retainAutosaves must be an integer of at least 1.");
  }

  const keep: string[] = [];
  const remove: string[] = [];
  let autosavesKept = 0;

  for (const candidate of [...candidates].sort(compareSnapshotsNewestFirst)) {
    if (candidate.kind === "explicit" || candidate.snapshotId === policy.newestValidSnapshotId) {
      keep.push(candidate.snapshotId);
      if (candidate.kind === "autosave") autosavesKept += 1;
    } else if (autosavesKept < policy.retainAutosaves) {
      keep.push(candidate.snapshotId);
      autosavesKept += 1;
    } else {
      remove.push(candidate.snapshotId);
    }
  }

  return { keep, remove };
}
