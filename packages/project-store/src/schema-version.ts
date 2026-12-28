export const CURRENT_DATABASE_SCHEMA_VERSION = 10;
export const CURRENT_PROJECT_SCHEMA_VERSION = 1;

export type SchemaKind = "database" | "project";

export class UnsupportedSchemaVersionError extends Error {
  readonly code = "UNSUPPORTED_SCHEMA_VERSION";

  constructor(
    readonly schemaKind: SchemaKind,
    readonly actualVersion: number,
    readonly supportedVersion: number,
  ) {
    super(
      `${schemaKind} schema version ${String(actualVersion)} is not supported; expected version ${String(supportedVersion)}`,
    );
    this.name = "UnsupportedSchemaVersionError";
  }
}

function assertVersion(
  schemaKind: SchemaKind,
  actualVersion: number,
  supportedVersion: number,
): void {
  if (!Number.isSafeInteger(actualVersion) || actualVersion < 1) {
    throw new UnsupportedSchemaVersionError(schemaKind, actualVersion, supportedVersion);
  }

  if (actualVersion !== supportedVersion) {
    throw new UnsupportedSchemaVersionError(schemaKind, actualVersion, supportedVersion);
  }
}

export function assertCurrentDatabaseSchemaVersion(version: number): void {
  assertVersion("database", version, CURRENT_DATABASE_SCHEMA_VERSION);
}

export function assertCurrentProjectSchemaVersion(version: number): void {
  assertVersion("project", version, CURRENT_PROJECT_SCHEMA_VERSION);
}
