import type { JsonValue, StructuredError } from "@opencut/contracts";

/**
 * Stable error codes returned by the local service. Every code on the wire uses
 * UPPER_SNAKE_CASE, the same scheme as timeline-core DOMAIN_ERROR_CODES, which route
 * handlers pass through unchanged with an HTTP status chosen in projects/domain-errors.ts.
 */
export const SERVICE_ERROR_CODES = {
  invalidHost: "INVALID_HOST",
  remoteAddressForbidden: "REMOTE_ADDRESS_FORBIDDEN",
  originNotAllowed: "ORIGIN_NOT_ALLOWED",
  sessionTokenRequired: "SESSION_TOKEN_REQUIRED",
  sessionTokenInvalid: "SESSION_TOKEN_INVALID",
  notFound: "NOT_FOUND",
  methodNotAllowed: "METHOD_NOT_ALLOWED",
  unsupportedMediaType: "UNSUPPORTED_MEDIA_TYPE",
  payloadTooLarge: "PAYLOAD_TOO_LARGE",
  invalidJson: "INVALID_JSON",
  invalidRequest: "INVALID_REQUEST",
  invalidPathParameter: "INVALID_PATH_PARAMETER",
  invalidPath: "INVALID_PATH",
  pathOutsideAllowedRoot: "PATH_OUTSIDE_ALLOWED_ROOT",
  invalidProjectId: "INVALID_PROJECT_ID",
  projectNotFound: "PROJECT_NOT_FOUND",
  projectBusy: "PROJECT_BUSY",
  recordingUnreadable: "RECORDING_UNREADABLE",
  frameUnavailable: "FRAME_UNAVAILABLE",
  cleanupUnavailable: "AUDIO_CLEANUP_UNAVAILABLE",
  slidesUnreadable: "SLIDES_UNREADABLE",
  privacyScanUnavailable: "PRIVACY_SCAN_UNAVAILABLE",
  equationInvalid: "EQUATION_INVALID",
  projectDataInvalid: "PROJECT_DATA_INVALID",
  idempotencyKeyRequired: "IDEMPOTENCY_KEY_REQUIRED",
  idempotencyKeyInvalid: "IDEMPOTENCY_KEY_INVALID",
  idempotencyKeyMismatch: "IDEMPOTENCY_KEY_MISMATCH",
  /** Same value as timeline-core DOMAIN_ERROR_CODES.idempotencyKeyConflict. */
  idempotencyKeyConflict: "IDEMPOTENCY_KEY_CONFLICT",
  /** Same value as timeline-core DOMAIN_ERROR_CODES.revisionConflict. */
  revisionConflict: "REVISION_CONFLICT",
  nothingToUndo: "NOTHING_TO_UNDO",
  nothingToRedo: "NOTHING_TO_REDO",
  snapshotWriteFailed: "SNAPSHOT_WRITE_FAILED",
  storageFull: "STORAGE_FULL",
  storagePermissionDenied: "STORAGE_PERMISSION_DENIED",
  unsupportedSubprotocol: "UNSUPPORTED_SUBPROTOCOL",
  serviceShuttingDown: "SERVICE_SHUTTING_DOWN",
  internalError: "INTERNAL_ERROR",
} as const;

export type ServiceErrorCode = (typeof SERVICE_ERROR_CODES)[keyof typeof SERVICE_ERROR_CODES];

export interface ServiceErrorOptions {
  readonly details?: JsonValue | null;
  readonly currentRevision?: number | null;
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * An error that is safe to return to the client. Its message and details must never
 * contain secrets, credentials, or raw request bodies.
 */
export class ServiceError extends Error {
  public readonly status: number;
  public readonly code: string;
  public readonly details: JsonValue | null;
  public readonly currentRevision: number | null;
  public readonly headers: Readonly<Record<string, string>>;

  public constructor(
    status: number,
    code: ServiceErrorCode | (string & {}),
    message: string,
    options: ServiceErrorOptions = {},
  ) {
    super(message);
    this.name = "ServiceError";
    this.status = status;
    this.code = code;
    this.details = options.details ?? null;
    this.currentRevision = options.currentRevision ?? null;
    this.headers = options.headers ?? {};
  }

  public toStructuredError(): StructuredError {
    return {
      code: this.code,
      message: this.message,
      details: this.details,
      currentRevision: this.currentRevision,
    };
  }
}

export interface ErrorResponseBody {
  readonly error: StructuredError;
}

export function isServiceError(error: unknown): error is ServiceError {
  return error instanceof ServiceError;
}

/**
 * Converts any thrown value into a client-safe ServiceError. Unknown errors become a
 * generic internal error so stack traces and internal messages are never disclosed.
 */
export function toServiceError(error: unknown): ServiceError {
  if (isServiceError(error)) {
    return error;
  }

  return new ServiceError(
    500,
    SERVICE_ERROR_CODES.internalError,
    "The local service encountered an unexpected error.",
  );
}

export function toErrorResponseBody(error: ServiceError): ErrorResponseBody {
  return { error: error.toStructuredError() };
}
