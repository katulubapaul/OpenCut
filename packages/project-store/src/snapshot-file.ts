import { createHash } from "node:crypto";

/*
 * On-disk format of Project snapshot files. A file holds a header (schema version, project
 * ID, revision, creation time, kind) and the snapshot payload, plus a SHA-256 checksum over
 * the canonical JSON form of the payload. Canonical JSON sorts object keys, so the checksum
 * does not depend on key order or whitespace in the file.
 */

export const SNAPSHOT_FILE_FORMAT = "opencut.project-snapshot";
export const SNAPSHOT_FILE_FORMAT_VERSION = 1;
export const SNAPSHOT_FILE_SUFFIX = ".snapshot.json";
export const SNAPSHOT_CHECKSUM_ALGORITHM = "sha256";

export const SNAPSHOT_KINDS = ["autosave", "explicit"] as const;
export type SnapshotKind = (typeof SNAPSHOT_KINDS)[number];

const SAFE_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,127})$/;
const CHECKSUM_PATTERN = /^[0-9a-f]{64}$/;
const FILE_KEYS = [
  "format",
  "formatVersion",
  "snapshotId",
  "schemaVersion",
  "projectId",
  "revision",
  "createdAt",
  "kind",
  "checksum",
  "payload",
] as const;

export interface SnapshotHeader {
  readonly snapshotId: string;
  /** Project schema version of the payload. */
  readonly schemaVersion: number;
  readonly projectId: string;
  readonly revision: number;
  /** ISO 8601 timestamp. */
  readonly createdAt: string;
  readonly kind: SnapshotKind;
}

export interface SnapshotFile extends SnapshotHeader {
  readonly format: typeof SNAPSHOT_FILE_FORMAT;
  readonly formatVersion: typeof SNAPSHOT_FILE_FORMAT_VERSION;
  readonly checksum: {
    readonly algorithm: typeof SNAPSHOT_CHECKSUM_ALGORITHM;
    readonly value: string;
  };
  readonly payload: unknown;
}

export interface SerializedSnapshot {
  readonly fileName: string;
  readonly contents: string;
  readonly checksum: string;
  readonly byteLength: number;
}

export type SnapshotValidationFailure =
  | "FILE_MISSING"
  | "INVALID_JSON"
  | "INVALID_FORMAT"
  | "UNSUPPORTED_FORMAT_VERSION"
  | "CHECKSUM_MISMATCH"
  | "HEADER_MISMATCH"
  | "UNSUPPORTED_SCHEMA_VERSION";

export type SnapshotValidationResult =
  | { readonly valid: true; readonly file: SnapshotFile }
  | { readonly valid: false; readonly reason: SnapshotValidationFailure; readonly message: string };

/** Values a snapshot file must match, usually taken from its SQLite metadata record. */
export interface SnapshotExpectations {
  readonly snapshotId?: string;
  readonly projectId?: string;
  readonly revision?: number;
  readonly kind?: SnapshotKind;
  readonly checksum?: string;
  /** When set, files with a different schema version are reported as unsupported. */
  readonly supportedSchemaVersion?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function canonicalize(value: unknown): string | undefined {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError("Snapshot payloads cannot contain non-finite numbers.");
      }
      return JSON.stringify(value);
    case "undefined":
      // Mirrors JSON.stringify, which omits undefined object properties.
      return undefined;
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalize(item) ?? "null").join(",")}]`;
      }
      if (!isPlainObject(value)) {
        throw new TypeError("Snapshot payloads can contain only plain JSON objects.");
      }
      const members: string[] = [];
      for (const key of Object.keys(value).sort()) {
        const member = canonicalize(value[key]);
        if (member !== undefined) members.push(`${JSON.stringify(key)}:${member}`);
      }
      return `{${members.join(",")}}`;
    }
    default:
      throw new TypeError(`Snapshot payloads cannot contain ${typeof value} values.`);
  }
}

/** Serializes a JSON value with recursively sorted object keys and no whitespace. */
export function canonicalJson(value: unknown): string {
  const result = canonicalize(value);
  if (result === undefined) {
    throw new TypeError("A snapshot payload must be a JSON value.");
  }
  return result;
}

/** Lowercase hex SHA-256 over the canonical JSON form of `payload`. */
export function computePayloadChecksum(payload: unknown): string {
  return createHash(SNAPSHOT_CHECKSUM_ALGORITHM)
    .update(canonicalJson(payload), "utf8")
    .digest("hex");
}

function assertHeader(header: SnapshotHeader): void {
  if (!SAFE_ID_PATTERN.test(header.snapshotId)) {
    throw new TypeError("snapshotId must be 1 to 128 letters, numbers, underscores, or hyphens.");
  }
  if (!SAFE_ID_PATTERN.test(header.projectId)) {
    throw new TypeError("projectId must be 1 to 128 letters, numbers, underscores, or hyphens.");
  }
  if (!Number.isSafeInteger(header.revision) || header.revision < 0) {
    throw new TypeError("revision must be a non-negative integer.");
  }
  if (!Number.isSafeInteger(header.schemaVersion) || header.schemaVersion < 1) {
    throw new TypeError("schemaVersion must be a positive integer.");
  }
  if (!SNAPSHOT_KINDS.includes(header.kind)) {
    throw new TypeError("kind must be autosave or explicit.");
  }
  if (Number.isNaN(Date.parse(header.createdAt))) {
    throw new TypeError("createdAt must be an ISO 8601 timestamp.");
  }
}

/**
 * File name for a snapshot. The zero-padded revision sorts names by revision; the kind and
 * ID keep names unique. Temporary files written by writeFileAtomic never end in the suffix.
 */
export function snapshotFileName(
  header: Pick<SnapshotHeader, "snapshotId" | "revision" | "kind">,
): string {
  if (!SAFE_ID_PATTERN.test(header.snapshotId)) {
    throw new TypeError("snapshotId must be 1 to 128 letters, numbers, underscores, or hyphens.");
  }
  return `${String(header.revision).padStart(12, "0")}-${header.kind}-${header.snapshotId}${SNAPSHOT_FILE_SUFFIX}`;
}

/**
 * Builds the file contents for a snapshot. The payload must be an object whose `projectId`
 * and `revision` equal the header values, so a file cannot pair one project's header with
 * another project's state.
 */
export function serializeSnapshotFile(
  header: SnapshotHeader,
  payload: unknown,
): SerializedSnapshot {
  assertHeader(header);
  if (
    !isPlainObject(payload) ||
    payload.projectId !== header.projectId ||
    payload.revision !== header.revision
  ) {
    throw new TypeError("The snapshot payload must carry the header projectId and revision.");
  }

  const checksum = computePayloadChecksum(payload);
  const file: SnapshotFile = {
    format: SNAPSHOT_FILE_FORMAT,
    formatVersion: SNAPSHOT_FILE_FORMAT_VERSION,
    snapshotId: header.snapshotId,
    schemaVersion: header.schemaVersion,
    projectId: header.projectId,
    revision: header.revision,
    createdAt: header.createdAt,
    kind: header.kind,
    checksum: { algorithm: SNAPSHOT_CHECKSUM_ALGORITHM, value: checksum },
    payload,
  };
  const contents = `${JSON.stringify(file)}\n`;
  return {
    fileName: snapshotFileName(header),
    contents,
    checksum,
    byteLength: Buffer.byteLength(contents, "utf8"),
  };
}

function invalid(reason: SnapshotValidationFailure, message: string): SnapshotValidationResult {
  return { valid: false, reason, message };
}

/** Parses snapshot file contents and verifies structure, checksum, and expectations. */
export function validateSnapshotFile(
  contents: string,
  expectations: SnapshotExpectations = {},
): SnapshotValidationResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return invalid("INVALID_JSON", "The snapshot file is not valid JSON.");
  }

  if (!isPlainObject(parsed) || parsed.format !== SNAPSHOT_FILE_FORMAT) {
    return invalid("INVALID_FORMAT", "The file is not an OpenCut project snapshot.");
  }
  if (parsed.formatVersion !== SNAPSHOT_FILE_FORMAT_VERSION) {
    return invalid(
      "UNSUPPORTED_FORMAT_VERSION",
      "The snapshot file format version is not supported.",
    );
  }
  const keys = Object.keys(parsed);
  if (
    keys.length !== FILE_KEYS.length ||
    !FILE_KEYS.every((key) => Object.prototype.hasOwnProperty.call(parsed, key))
  ) {
    return invalid("INVALID_FORMAT", "The snapshot file has missing or unexpected fields.");
  }

  const { snapshotId, schemaVersion, projectId, revision, createdAt, kind, checksum, payload } =
    parsed;
  if (
    typeof snapshotId !== "string" ||
    typeof projectId !== "string" ||
    typeof schemaVersion !== "number" ||
    typeof revision !== "number" ||
    typeof createdAt !== "string" ||
    typeof kind !== "string"
  ) {
    return invalid("INVALID_FORMAT", "The snapshot header has invalid field types.");
  }
  const header = {
    snapshotId,
    schemaVersion,
    projectId,
    revision,
    createdAt,
    kind,
  } as SnapshotHeader;
  try {
    assertHeader(header);
  } catch {
    return invalid("INVALID_FORMAT", "The snapshot header has invalid values.");
  }
  if (
    !isPlainObject(checksum) ||
    Object.keys(checksum).length !== 2 ||
    checksum.algorithm !== SNAPSHOT_CHECKSUM_ALGORITHM ||
    typeof checksum.value !== "string" ||
    !CHECKSUM_PATTERN.test(checksum.value)
  ) {
    return invalid("INVALID_FORMAT", "The snapshot checksum is missing or malformed.");
  }

  let actualChecksum: string;
  try {
    actualChecksum = computePayloadChecksum(payload);
  } catch {
    return invalid("INVALID_FORMAT", "The snapshot payload is not valid JSON data.");
  }
  if (actualChecksum !== checksum.value) {
    return invalid("CHECKSUM_MISMATCH", "The snapshot payload does not match its checksum.");
  }

  if (
    !isPlainObject(payload) ||
    payload.projectId !== header.projectId ||
    payload.revision !== header.revision
  ) {
    return invalid("HEADER_MISMATCH", "The snapshot payload does not match its header.");
  }

  const mismatched =
    (expectations.snapshotId !== undefined && expectations.snapshotId !== header.snapshotId) ||
    (expectations.projectId !== undefined && expectations.projectId !== header.projectId) ||
    (expectations.revision !== undefined && expectations.revision !== header.revision) ||
    (expectations.kind !== undefined && expectations.kind !== header.kind) ||
    (expectations.checksum !== undefined && expectations.checksum !== checksum.value);
  if (mismatched) {
    return invalid("HEADER_MISMATCH", "The snapshot file does not match its saved metadata.");
  }

  if (
    expectations.supportedSchemaVersion !== undefined &&
    header.schemaVersion !== expectations.supportedSchemaVersion
  ) {
    return invalid(
      "UNSUPPORTED_SCHEMA_VERSION",
      "The snapshot uses an unsupported schema version.",
    );
  }

  return {
    valid: true,
    file: {
      format: SNAPSHOT_FILE_FORMAT,
      formatVersion: SNAPSHOT_FILE_FORMAT_VERSION,
      ...header,
      checksum: { algorithm: SNAPSHOT_CHECKSUM_ALGORITHM, value: checksum.value },
      payload,
    },
  };
}
