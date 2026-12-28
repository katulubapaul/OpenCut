import {
  HistoryEntryV1Schema,
  type CommandEnvelopeV1,
  type HistoryEntryV1,
  type ProjectSnapshotV1,
} from "@opencut/contracts";

export interface HistoryEntryMetadata {
  id: string;
  appliedAt: string;
}

/**
 * Runtime state used to restore project snapshots without adding inverse commands
 * to the persisted command contract. Checkpoints are kept in lockstep with the
 * retained history branch: checkpoint zero is the pre-history state and each
 * later checkpoint is the editable state after its corresponding entry.
 */
export interface EditHistoryState {
  readonly snapshot: ProjectSnapshotV1;
  readonly checkpoints: readonly ProjectSnapshotV1[];
}

export type NormalizedProjectSnapshot = Omit<ProjectSnapshotV1, "revision" | "history">;

function clone<T>(value: T): T {
  return structuredClone(value);
}

function assertSafeNextRevision(revision: number): number {
  const nextRevision = revision + 1;
  if (!Number.isSafeInteger(nextRevision)) {
    throw new RangeError("Project revision cannot exceed the safe integer range");
  }
  return nextRevision;
}

function compareById(left: { id: string }, right: { id: string }): number {
  return left.id.localeCompare(right.id);
}

function canonicalizeSnapshot(snapshot: NormalizedProjectSnapshot): NormalizedProjectSnapshot {
  const normalized = clone(snapshot);

  normalized.assets = Object.fromEntries(
    Object.entries(normalized.assets).sort(([left], [right]) => left.localeCompare(right)),
  );
  normalized.transcripts = Object.fromEntries(
    Object.entries(normalized.transcripts)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([id, transcript]) => [
        id,
        {
          ...transcript,
          segments: [...transcript.segments]
            .sort(
              (left, right) =>
                left.startUs - right.startUs ||
                left.endUs - right.endUs ||
                compareById(left, right),
            )
            .map((segment) => ({
              ...segment,
              words: [...segment.words].sort(
                (left, right) =>
                  left.startUs - right.startUs ||
                  left.endUs - right.endUs ||
                  compareById(left, right),
              ),
            })),
          failedRanges: [...transcript.failedRanges].sort(
            (left, right) => left.startUs - right.startUs || left.endUs - right.endUs,
          ),
        },
      ]),
  );
  normalized.variants = Object.fromEntries(
    Object.entries(normalized.variants)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([id, variant]) => [
        id,
        {
          ...variant,
          tracks: [...variant.tracks]
            .sort((left, right) => left.order - right.order || compareById(left, right))
            .map((track) => ({
              ...track,
              clips: [...track.clips].sort(
                (left, right) =>
                  left.timelineStartUs - right.timelineStartUs || compareById(left, right),
              ),
            })),
        },
      ]),
  );

  return normalized;
}

function assertHistoryShape(history: EditHistoryState): void {
  const { cursor, entries } = history.snapshot.history;
  if (cursor > entries.length) {
    throw new RangeError("History cursor cannot exceed the number of entries");
  }
  if (history.checkpoints.length !== entries.length + 1) {
    throw new RangeError(
      "History checkpoints must contain one state per entry plus the base state",
    );
  }
}

function restoreCheckpoint(history: EditHistoryState, cursor: number): EditHistoryState {
  assertHistoryShape(history);
  const checkpoint = history.checkpoints[cursor];
  if (checkpoint === undefined) {
    throw new RangeError(`History checkpoint ${cursor} does not exist`);
  }

  const snapshot = clone(checkpoint);
  snapshot.revision = assertSafeNextRevision(history.snapshot.revision);
  // The Source Asset registry is outside the Edit History: assets registered after the
  // checkpoint was taken stay registered, and the current records take precedence.
  snapshot.assets = { ...snapshot.assets, ...clone(history.snapshot.assets) };
  // Transcripts are outside the Edit History too.
  snapshot.transcripts = { ...snapshot.transcripts, ...clone(history.snapshot.transcripts) };
  snapshot.history = {
    cursor,
    entries: clone(history.snapshot.history.entries),
  };

  return {
    snapshot,
    checkpoints: clone(history.checkpoints),
  };
}

/** Creates the persisted entry for one successfully applied command. */
export function createHistoryEntry(
  envelope: CommandEnvelopeV1,
  revision: number,
  metadata: HistoryEntryMetadata,
): HistoryEntryV1 {
  return HistoryEntryV1Schema.parse({
    id: metadata.id,
    revision,
    appliedAt: metadata.appliedAt,
    envelope: clone(envelope),
  });
}

/** Starts history tracking for a new or fully compacted project snapshot. */
export function initializeEditHistory(snapshot: ProjectSnapshotV1): EditHistoryState {
  if (snapshot.history.cursor !== 0 || snapshot.history.entries.length !== 0) {
    throw new RangeError("History initialization requires a snapshot with empty history");
  }

  const initial = clone(snapshot);
  return {
    snapshot: initial,
    checkpoints: [clone(initial)],
  };
}

/**
 * Records an applied edit and its resulting snapshot. If the cursor is behind
 * the branch tip, entries and checkpoints after the cursor are discarded first.
 */
export function appendHistoryEntry(
  history: EditHistoryState,
  nextSnapshot: ProjectSnapshotV1,
  entry: HistoryEntryV1,
): EditHistoryState {
  assertHistoryShape(history);

  if (nextSnapshot.projectId !== history.snapshot.projectId) {
    throw new TypeError("Cannot append a snapshot from another project");
  }
  if (entry.revision !== nextSnapshot.revision) {
    throw new RangeError("History entry revision must match the resulting snapshot revision");
  }
  if (entry.envelope.expectedRevision !== history.snapshot.revision) {
    throw new RangeError("Command expected revision must match the current snapshot revision");
  }

  const retainedEntries = history.snapshot.history.entries.slice(
    0,
    history.snapshot.history.cursor,
  );
  const retainedCheckpoints = history.checkpoints.slice(0, history.snapshot.history.cursor + 1);
  const entries = [...clone(retainedEntries), clone(entry)];
  const snapshot = clone(nextSnapshot);
  snapshot.history = { cursor: entries.length, entries };

  return {
    snapshot,
    checkpoints: [...clone(retainedCheckpoints), clone(snapshot)],
  };
}

/** Restores the previous editable state and keeps the forward branch for redo. */
export function undo(history: EditHistoryState): EditHistoryState {
  if (!canUndo(history)) return history;
  return restoreCheckpoint(history, history.snapshot.history.cursor - 1);
}

/** Restores the next editable state from the retained history branch. */
export function redo(history: EditHistoryState): EditHistoryState {
  if (!canRedo(history)) return history;
  return restoreCheckpoint(history, history.snapshot.history.cursor + 1);
}

export function canUndo(history: EditHistoryState): boolean {
  assertHistoryShape(history);
  return history.snapshot.history.cursor > 0;
}

export function canRedo(history: EditHistoryState): boolean {
  assertHistoryShape(history);
  return history.snapshot.history.cursor < history.snapshot.history.entries.length;
}

/**
 * Removes operational revision and history metadata and canonicalizes maps,
 * Tracks, Clips, Transcript segments, and words for semantic comparison.
 */
export function normalizeProjectSnapshot(snapshot: ProjectSnapshotV1): NormalizedProjectSnapshot {
  const editableState: Partial<ProjectSnapshotV1> = clone(snapshot);
  delete editableState.revision;
  delete editableState.history;
  return canonicalizeSnapshot(editableState as NormalizedProjectSnapshot);
}

export function projectSnapshotsEqual(left: ProjectSnapshotV1, right: ProjectSnapshotV1): boolean {
  return (
    JSON.stringify(normalizeProjectSnapshot(left)) ===
    JSON.stringify(normalizeProjectSnapshot(right))
  );
}
