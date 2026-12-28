import type { CommandEnvelopeV1, HistoryEntryV1, ProjectSnapshotV1 } from "@opencut/contracts";

import { canonicalizeVariant } from "./canonical-order.js";
import { checkCommandPreconditions } from "./command-preconditions.js";
import { InvalidEditCommandError, reduceEditCommand } from "./command-reducer.js";
import { DOMAIN_ERROR_CODES, TimelineDomainError } from "./domain-errors.js";
import { createPreviewInvalidations, type PreviewInvalidation } from "./preview-invalidations.js";

export interface ApplyCommandOptions {
  appliedAt?: string;
  historyEntryId?: string;
}

export interface ApplyResult {
  snapshot: ProjectSnapshotV1;
  historyEntry: HistoryEntryV1;
  invalidations: PreviewInvalidation[];
  replayed: boolean;
}

/** Applies one envelope atomically after revision and idempotency checks. */
export function applyCommand(
  snapshot: ProjectSnapshotV1,
  envelope: CommandEnvelopeV1,
  options: ApplyCommandOptions = {},
): ApplyResult {
  const precondition = checkCommandPreconditions(snapshot, envelope);
  if (precondition.status === "rejected") throw precondition.error;
  if (precondition.status === "replay") {
    return {
      snapshot,
      historyEntry: precondition.historyEntry,
      invalidations: [],
      replayed: true,
    };
  }

  const revision = snapshot.revision + 1;
  if (!Number.isSafeInteger(revision)) {
    throw new TimelineDomainError(
      DOMAIN_ERROR_CODES.revisionLimitExceeded,
      "The Project revision cannot exceed the safe integer range.",
      snapshot.revision,
    );
  }

  const invalidations = createPreviewInvalidations(snapshot, envelope.command);
  let edited: ProjectSnapshotV1;
  try {
    edited = reduceEditCommand(snapshot, envelope.command);
  } catch (error) {
    if (!(error instanceof InvalidEditCommandError)) throw error;
    throw new TimelineDomainError(
      DOMAIN_ERROR_CODES.invalidEditCommand,
      error.message,
      snapshot.revision,
      { validationErrors: [...error.errors] },
    );
  }

  const historyEntry: HistoryEntryV1 = {
    id: options.historyEntryId ?? envelope.id,
    revision,
    appliedAt: options.appliedAt ?? new Date().toISOString(),
    envelope: structuredClone(envelope),
  };
  const retainedEntries = snapshot.history.entries.slice(0, snapshot.history.cursor);
  const variants = Object.fromEntries(
    Object.entries(edited.variants).map(([id, variant]) => [id, canonicalizeVariant(variant)]),
  );
  const entries = [...structuredClone(retainedEntries), historyEntry];

  return {
    snapshot: {
      ...edited,
      revision,
      variants,
      history: { cursor: entries.length, entries },
    },
    historyEntry,
    invalidations,
    replayed: false,
  };
}
