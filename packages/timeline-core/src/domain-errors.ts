export const DOMAIN_ERROR_CODES = {
  revisionConflict: "REVISION_CONFLICT",
  idempotencyKeyConflict: "IDEMPOTENCY_KEY_CONFLICT",
  commandIdConflict: "COMMAND_ID_CONFLICT",
  invalidEditCommand: "INVALID_EDIT_COMMAND",
  revisionLimitExceeded: "REVISION_LIMIT_EXCEEDED",
  variantNotFound: "VARIANT_NOT_FOUND",
  trackNotFound: "TRACK_NOT_FOUND",
  clipNotFound: "CLIP_NOT_FOUND",
  assetNotFound: "ASSET_NOT_FOUND",
  duplicateEntityId: "DUPLICATE_ENTITY_ID",
  incompatibleTrack: "INCOMPATIBLE_TRACK",
  invalidTimeRange: "INVALID_TIME_RANGE",
  sourceRangeExceeded: "SOURCE_RANGE_EXCEEDED",
  unsupportedCommand: "UNSUPPORTED_COMMAND",
} as const;

export type DomainErrorCode = (typeof DOMAIN_ERROR_CODES)[keyof typeof DOMAIN_ERROR_CODES];

export interface DomainErrorRecord {
  code: DomainErrorCode;
  message: string;
  currentRevision: number;
  details: Readonly<Record<string, unknown>>;
}

export class TimelineDomainError extends Error {
  public readonly code: DomainErrorCode;
  public readonly currentRevision: number;
  public readonly details: Readonly<Record<string, unknown>>;

  public constructor(
    code: DomainErrorCode,
    message: string,
    currentRevision: number,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = "TimelineDomainError";
    this.code = code;
    this.currentRevision = currentRevision;
    this.details = details;
  }

  public toRecord(): DomainErrorRecord {
    return {
      code: this.code,
      message: this.message,
      currentRevision: this.currentRevision,
      details: this.details,
    };
  }
}
