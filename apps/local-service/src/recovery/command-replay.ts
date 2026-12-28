import {
  CommandEnvelopeV1Schema,
  IdSchema,
  ProjectSnapshotV1Schema,
  ProxyDescriptorSchema,
  SourceAssetV1Schema,
  TranscriptV1Schema,
  type ProjectSnapshotV1,
  type SourceAssetV1,
} from "@opencut/contracts";
import type { ProjectCommandRecord } from "@opencut/project-store/repository";
import {
  applyCommand,
  canRedo,
  canUndo,
  projectSnapshotsEqual,
  redo,
  registerSourceAssets,
  undo,
  updateSourceAssetProxy,
  upsertTranscript,
  validateProject,
  type EditHistoryState,
} from "@opencut/timeline-core";
import { z } from "zod";

/*
 * Rebuilds Project state from a recovery base and the authoritative command log. All
 * state changes go through timeline-core, exactly as the project service applied them,
 * so a replayed revision equals the revision the service committed.
 */

export type ReplayStopReason =
  | "REVISION_GAP"
  | "UNEXPECTED_OPERATION"
  | "INVALID_ENVELOPE"
  | "COMMAND_REJECTED"
  | "HISTORY_UNAVAILABLE"
  | "RESULT_MISMATCH";

export interface ReplayStop {
  /** Log revision that could not be replayed. */
  readonly revision: number;
  readonly reason: ReplayStopReason;
}

export interface ReplayResult {
  readonly state: EditHistoryState;
  /** Log entries applied on top of the base. */
  readonly replayedCount: number;
  /** First log entry that could not be replayed, or null when every entry replayed. */
  readonly stoppedAt: ReplayStop | null;
}

export interface ReplayOptions {
  /**
   * Edit History entries removed from the base by compaction. The log records the
   * service's cursor, which is this many positions ahead of a compacted replay.
   */
  readonly cursorOffset?: number;
}

export interface CheckpointRebuild {
  /** `limited` when older edits can no longer be undone after recovery. */
  readonly undoHistory: "full" | "limited";
  readonly state: EditHistoryState;
  /** Pass to replayCommands as `cursorOffset`. */
  readonly cursorOffset: number;
}

/** Checkpoints hold editable state only, as the project service stores them. */
export function toCheckpoint(snapshot: ProjectSnapshotV1): ProjectSnapshotV1 {
  return { ...structuredClone(snapshot), history: { cursor: 0, entries: [] } };
}

/** Parses one stored checkpoint, or returns null when it is not a valid Project state. */
export function parseCheckpoint(json: string | undefined): ProjectSnapshotV1 | null {
  if (json === undefined) return null;
  try {
    const parsed = ProjectSnapshotV1Schema.safeParse(JSON.parse(json));
    return parsed.success && validateProject(parsed.data).success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Recreates the undo checkpoints of `snapshot` by applying its retained Edit History
 * entries, in order, to the project's starting state (checkpoint zero). Undo restores
 * checkpoints exactly (apart from the Source Asset registry, which undo never shrinks),
 * so each entry was originally applied to the checkpoint before it.
 *
 * When the starting state is unavailable or the rebuilt state at the cursor does not
 * match `snapshot`, undo starts over at the recovered state: the history is compacted to
 * no entries and older edits can no longer be undone.
 */
export function rebuildCheckpoints(
  snapshot: ProjectSnapshotV1,
  startingState: ProjectSnapshotV1 | null,
): CheckpointRebuild {
  const { entries, cursor } = snapshot.history;
  if (startingState !== null) {
    try {
      // Source Assets are never removed and sit outside the Edit History, so the
      // snapshot's registry covers every asset an earlier entry could reference.
      const start = { ...toCheckpoint(startingState), assets: structuredClone(snapshot.assets) };
      const checkpoints: ProjectSnapshotV1[] = [start];
      let working = start;
      for (const entry of entries) {
        working = { ...working, revision: entry.envelope.expectedRevision };
        const applied = applyCommand(working, entry.envelope, {
          appliedAt: entry.appliedAt,
          historyEntryId: entry.id,
        });
        working = toCheckpoint(applied.snapshot);
        checkpoints.push(working);
      }
      const atCursor = checkpoints[cursor];
      if (atCursor !== undefined && projectSnapshotsEqual(atCursor, snapshot)) {
        return {
          undoHistory: "full",
          state: { snapshot: structuredClone(snapshot), checkpoints },
          cursorOffset: 0,
        };
      }
    } catch {
      // Fall through to a compacted history.
    }
  }

  const compacted: ProjectSnapshotV1 = {
    ...structuredClone(snapshot),
    history: { cursor: 0, entries: [] },
  };
  return {
    undoHistory: "limited",
    state: { snapshot: compacted, checkpoints: [toCheckpoint(compacted)] },
    cursorOffset: cursor,
  };
}

const ImportedAssetsSchema = z.object({ assets: z.array(SourceAssetV1Schema).min(1) }).strict();

const AssetProxyUpdateSchema = z
  .object({ assetId: IdSchema, proxy: ProxyDescriptorSchema.nullable() })
  .strict();

const TranscriptUpdateSchema = z.object({ transcript: TranscriptV1Schema }).strict();

function parseTranscriptUpdate(json: string | null) {
  if (json === null) return null;
  try {
    const parsed = TranscriptUpdateSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data.transcript : null;
  } catch {
    return null;
  }
}

function parseAssetProxyUpdate(json: string | null) {
  if (json === null) return null;
  try {
    const parsed = AssetProxyUpdateSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function parseImportedAssets(json: string | null): SourceAssetV1[] | null {
  if (json === null) return null;
  try {
    const parsed = ImportedAssetsSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data.assets : null;
  } catch {
    return null;
  }
}

function parseEnvelope(json: string | null) {
  if (json === null) return null;
  try {
    const parsed = CommandEnvelopeV1Schema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Replays log entries with a revision above the base revision, in order. Replay stops at
 * the first entry that cannot be reproduced and keeps the state reached before it.
 */
export function replayCommands(
  base: EditHistoryState,
  log: readonly ProjectCommandRecord[],
  options: ReplayOptions = {},
): ReplayResult {
  const cursorOffset = options.cursorOffset ?? 0;
  let state = base;
  let replayedCount = 0;
  const pending = log
    .filter((record) => record.revision > base.snapshot.revision)
    .sort((left, right) => left.revision - right.revision);

  const stop = (record: ProjectCommandRecord, reason: ReplayStopReason): ReplayResult => ({
    state,
    replayedCount,
    stoppedAt: { revision: record.revision, reason },
  });

  for (const record of pending) {
    const current = state.snapshot;
    if (record.revision !== current.revision + 1) return stop(record, "REVISION_GAP");

    let next: EditHistoryState;
    try {
      if (record.operation === "command") {
        const envelope = parseEnvelope(record.envelopeJson);
        if (envelope === null) return stop(record, "INVALID_ENVELOPE");
        const applied = applyCommand(current, envelope, { appliedAt: record.createdAt });
        if (applied.replayed) return stop(record, "COMMAND_REJECTED");
        const retained = state.checkpoints.slice(0, current.history.cursor + 1);
        next = {
          snapshot: applied.snapshot,
          checkpoints: [...retained, toCheckpoint(applied.snapshot)],
        };
      } else if (record.operation === "import_assets") {
        const assets = parseImportedAssets(record.envelopeJson);
        if (assets === null) return stop(record, "INVALID_ENVELOPE");
        // Registration is outside the Edit History, so the checkpoints are unchanged.
        next = { snapshot: registerSourceAssets(current, assets), checkpoints: state.checkpoints };
      } else if (record.operation === "update_asset_proxy") {
        const update = parseAssetProxyUpdate(record.envelopeJson);
        if (update === null) return stop(record, "INVALID_ENVELOPE");
        // Derived-media status is outside the Edit History, like asset registration.
        next = {
          snapshot: updateSourceAssetProxy(current, update.assetId, update.proxy),
          checkpoints: state.checkpoints,
        };
      } else if (record.operation === "update_transcript") {
        const transcript = parseTranscriptUpdate(record.envelopeJson);
        if (transcript === null) return stop(record, "INVALID_ENVELOPE");
        // Transcription results are outside the Edit History, like asset registration.
        next = { snapshot: upsertTranscript(current, transcript), checkpoints: state.checkpoints };
      } else if (record.operation === "undo" || record.operation === "redo") {
        const allowed = record.operation === "undo" ? canUndo(state) : canRedo(state);
        if (!allowed) return stop(record, "HISTORY_UNAVAILABLE");
        next = record.operation === "undo" ? undo(state) : redo(state);
      } else {
        return stop(record, "UNEXPECTED_OPERATION");
      }
    } catch {
      return stop(record, "COMMAND_REJECTED");
    }

    if (
      next.snapshot.revision !== record.revision ||
      next.snapshot.history.cursor + cursorOffset !== record.historyCursor ||
      !validateProject(next.snapshot).success
    ) {
      return stop(record, "RESULT_MISMATCH");
    }
    state = next;
    replayedCount += 1;
  }

  return { state, replayedCount, stoppedAt: null };
}
