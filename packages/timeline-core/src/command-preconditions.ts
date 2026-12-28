import type { CommandEnvelopeV1, HistoryEntryV1, ProjectSnapshotV1 } from "@opencut/contracts";

import { DOMAIN_ERROR_CODES, TimelineDomainError } from "./domain-errors.js";

export type CommandPreconditionResult =
  | { status: "accepted" }
  | { status: "replay"; historyEntry: HistoryEntryV1 }
  | { status: "rejected"; error: TimelineDomainError };

/**
 * Checks retry identity before revision so an exact retry remains idempotent after
 * the original command advanced the Project revision.
 */
export function checkCommandPreconditions(
  snapshot: ProjectSnapshotV1,
  envelope: CommandEnvelopeV1,
): CommandPreconditionResult {
  const entryWithKey = snapshot.history.entries.find(
    (entry) => entry.envelope.idempotencyKey === envelope.idempotencyKey,
  );

  if (entryWithKey !== undefined) {
    if (deepEqual(entryWithKey.envelope, envelope)) {
      return { status: "replay", historyEntry: entryWithKey };
    }

    return {
      status: "rejected",
      error: new TimelineDomainError(
        DOMAIN_ERROR_CODES.idempotencyKeyConflict,
        "The idempotency key has already been used for a different command.",
        snapshot.revision,
        {
          idempotencyKey: envelope.idempotencyKey,
          existingCommandId: entryWithKey.envelope.id,
          receivedCommandId: envelope.id,
        },
      ),
    };
  }

  const entryWithId = snapshot.history.entries.find((entry) => entry.envelope.id === envelope.id);
  if (entryWithId !== undefined) {
    return {
      status: "rejected",
      error: new TimelineDomainError(
        DOMAIN_ERROR_CODES.commandIdConflict,
        "The command ID has already been used with a different idempotency key.",
        snapshot.revision,
        {
          commandId: envelope.id,
          existingIdempotencyKey: entryWithId.envelope.idempotencyKey,
          receivedIdempotencyKey: envelope.idempotencyKey,
        },
      ),
    };
  }

  if (envelope.expectedRevision !== snapshot.revision) {
    return {
      status: "rejected",
      error: new TimelineDomainError(
        DOMAIN_ERROR_CODES.revisionConflict,
        `Expected Project revision ${envelope.expectedRevision}, but the current revision is ${snapshot.revision}.`,
        snapshot.revision,
        {
          expectedRevision: envelope.expectedRevision,
          actualRevision: snapshot.revision,
        },
      ),
    };
  }

  return { status: "accepted" };
}

export function assertCommandPreconditions(
  snapshot: ProjectSnapshotV1,
  envelope: CommandEnvelopeV1,
): HistoryEntryV1 | null {
  const result = checkCommandPreconditions(snapshot, envelope);
  if (result.status === "rejected") throw result.error;
  return result.status === "replay" ? result.historyEntry : null;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (typeof left !== typeof right || left === null || right === null) return false;

  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
    return left.every((value, index) => deepEqual(value, right[index]));
  }

  if (typeof left !== "object" || typeof right !== "object") return false;

  const leftRecord = left as Record<string, unknown>;
  const rightRecord = right as Record<string, unknown>;
  const leftKeys = Object.keys(leftRecord).sort();
  const rightKeys = Object.keys(rightRecord).sort();
  if (!deepEqual(leftKeys, rightKeys)) return false;
  return leftKeys.every((key) => deepEqual(leftRecord[key], rightRecord[key]));
}
