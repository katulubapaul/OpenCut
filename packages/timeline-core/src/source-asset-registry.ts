import {
  ProxyDescriptorSchema,
  SourceAssetV1Schema,
  TranscriptV1Schema,
  type ProjectSnapshotV1,
  type SourceAssetV1,
  type TranscriptV1,
} from "@opencut/contracts";

import { DOMAIN_ERROR_CODES, TimelineDomainError } from "./domain-errors.js";

/*
 * The Source Asset registry is Project state outside the Edit History. Registering assets
 * creates a new Project revision but no history entry, so undo and redo never remove an
 * imported asset (see restoreCheckpoint in history.ts). Registered assets are immutable:
 * an existing asset ID can never be registered again with different content.
 */

function clone<T>(value: T): T {
  return structuredClone(value);
}

/** The registered asset with this source location and fingerprint, if any. */
export function findRegisteredSourceAsset(
  snapshot: ProjectSnapshotV1,
  sourceUri: string,
  fingerprint: string,
): SourceAssetV1 | undefined {
  return Object.values(snapshot.assets)
    .sort((left, right) => left.id.localeCompare(right.id))
    .find((asset) => asset.sourceUri === sourceUri && asset.fingerprint === fingerprint);
}

/**
 * Returns a new snapshot, one revision later, with `assets` added to the registry.
 * Timeline variants, Transcripts, and the Edit History are unchanged. Rejects an empty
 * list, invalid records, duplicate IDs within the list, and IDs already registered.
 */
export function registerSourceAssets(
  snapshot: ProjectSnapshotV1,
  assets: readonly SourceAssetV1[],
): ProjectSnapshotV1 {
  const reject = (message: string, details: Readonly<Record<string, unknown>> = {}): never => {
    throw new TimelineDomainError(
      DOMAIN_ERROR_CODES.duplicateEntityId,
      message,
      snapshot.revision,
      details,
    );
  };

  if (assets.length === 0) {
    throw new TimelineDomainError(
      DOMAIN_ERROR_CODES.invalidEditCommand,
      "At least one Source Asset is required.",
      snapshot.revision,
    );
  }

  const nextRevision = snapshot.revision + 1;
  if (!Number.isSafeInteger(nextRevision)) {
    throw new TimelineDomainError(
      DOMAIN_ERROR_CODES.revisionLimitExceeded,
      "Project revision cannot exceed the safe integer range.",
      snapshot.revision,
    );
  }

  const registered = clone(snapshot.assets);
  for (const candidate of assets) {
    const parsed = SourceAssetV1Schema.safeParse(candidate);
    if (!parsed.success) {
      throw new TimelineDomainError(
        DOMAIN_ERROR_CODES.invalidEditCommand,
        "A Source Asset record is invalid.",
        snapshot.revision,
      );
    }
    if (Object.hasOwn(registered, parsed.data.id)) {
      reject(`Source Asset ${parsed.data.id} is already registered.`, { assetId: parsed.data.id });
    }
    registered[parsed.data.id] = parsed.data;
  }

  return { ...clone(snapshot), revision: nextRevision, assets: registered };
}

export type ProxyDescriptor = NonNullable<SourceAssetV1["proxy"]>;

/**
 * Returns a new snapshot, one revision later, in which one registered Source Asset has
 * `proxy` as its Proxy Media descriptor. Only the derived-media status changes: the
 * source URI, fingerprint, probe, and availability stay as registered, and so do the
 * Timeline variants, Transcripts, and Edit History. Like registration, this is outside
 * the Edit History, so undo and redo keep the current descriptor.
 */
export function updateSourceAssetProxy(
  snapshot: ProjectSnapshotV1,
  assetId: string,
  proxy: ProxyDescriptor | null,
): ProjectSnapshotV1 {
  const asset = Object.hasOwn(snapshot.assets, assetId) ? snapshot.assets[assetId] : undefined;
  if (asset === undefined) {
    throw new TimelineDomainError(
      DOMAIN_ERROR_CODES.assetNotFound,
      `Source Asset ${assetId} is not registered.`,
      snapshot.revision,
      { assetId },
    );
  }
  const parsed = proxy === null ? null : ProxyDescriptorSchema.safeParse(proxy);
  if (parsed !== null && !parsed.success) {
    throw new TimelineDomainError(
      DOMAIN_ERROR_CODES.invalidEditCommand,
      "The Proxy Media descriptor is invalid.",
      snapshot.revision,
      { assetId },
    );
  }

  const nextRevision = snapshot.revision + 1;
  if (!Number.isSafeInteger(nextRevision)) {
    throw new TimelineDomainError(
      DOMAIN_ERROR_CODES.revisionLimitExceeded,
      "Project revision cannot exceed the safe integer range.",
      snapshot.revision,
    );
  }

  const next = clone(snapshot);
  next.revision = nextRevision;
  next.assets[assetId] = { ...clone(asset), proxy: parsed === null ? null : parsed.data };
  return next;
}

/**
 * Returns a new snapshot, one revision later, with `transcript` stored (created or
 * replaced by ID). Transcripts are produced by transcription outside the Edit History,
 * like asset registration, so undo and redo never remove or roll back a Transcript.
 */
export function upsertTranscript(
  snapshot: ProjectSnapshotV1,
  transcript: TranscriptV1,
): ProjectSnapshotV1 {
  const parsed = TranscriptV1Schema.safeParse(transcript);
  if (!parsed.success) {
    throw new TimelineDomainError(
      DOMAIN_ERROR_CODES.invalidEditCommand,
      "The Transcript is invalid.",
      snapshot.revision,
      { transcriptId: transcript.id },
    );
  }
  if (!Object.hasOwn(snapshot.assets, parsed.data.assetId)) {
    throw new TimelineDomainError(
      DOMAIN_ERROR_CODES.assetNotFound,
      `Source Asset ${parsed.data.assetId} is not registered.`,
      snapshot.revision,
      { assetId: parsed.data.assetId },
    );
  }
  const nextRevision = snapshot.revision + 1;
  if (!Number.isSafeInteger(nextRevision)) {
    throw new TimelineDomainError(
      DOMAIN_ERROR_CODES.revisionLimitExceeded,
      "Project revision cannot exceed the safe integer range.",
      snapshot.revision,
    );
  }
  const next = clone(snapshot);
  next.revision = nextRevision;
  next.transcripts = { ...next.transcripts, [parsed.data.id]: clone(parsed.data) };
  return next;
}
