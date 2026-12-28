import { StructuredErrorSchema, type JsonValue, type StructuredError } from "@opencut/contracts";

/** Error codes produced by the client itself, before or instead of a service response. */
export const CLIENT_ERROR_CODES = {
  networkUnavailable: "network_unavailable",
  requestTimeout: "request_timeout",
  invalidRequest: "invalid_request",
  invalidResponse: "invalid_response",
  noProjectOpen: "no_project_open",
} as const;

/**
 * Error codes the client reacts to specifically when the service returns them. Service
 * codes use UPPER_SNAKE_CASE, matching the local service and timeline-core domain errors.
 */
export const SERVICE_ERROR_CODES = {
  revisionConflict: "REVISION_CONFLICT",
  sessionTokenRequired: "SESSION_TOKEN_REQUIRED",
  sessionTokenInvalid: "SESSION_TOKEN_INVALID",
} as const;

/**
 * A structured failure from the local service or from the client transport.
 * Every failure surfaced to the UI is a ServiceError so components render one shape.
 */
export class ServiceError extends Error {
  public readonly code: string;
  public readonly details: JsonValue | null;
  public readonly currentRevision: number | null;
  /** HTTP status, or null when the failure happened before a response arrived. */
  public readonly status: number | null;

  public constructor(error: StructuredError, status: number | null = null) {
    super(error.message);
    this.name = "ServiceError";
    this.code = error.code;
    this.details = error.details;
    this.currentRevision = error.currentRevision;
    this.status = status;
  }

  public toStructured(): StructuredError {
    return {
      code: this.code,
      message: this.message,
      details: this.details,
      currentRevision: this.currentRevision,
    };
  }
}

export function clientError(
  code: string,
  message: string,
  details: JsonValue | null = null,
): ServiceError {
  return new ServiceError({ code, message, details, currentRevision: null });
}

/**
 * Reads a structured error from a failed response body. The service may send either
 * `{ "error": StructuredError }` or a bare StructuredError; anything else becomes a
 * generic HTTP error so untrusted bodies never reach the UI verbatim.
 */
export function parseErrorBody(body: unknown, status: number): ServiceError {
  const candidate =
    typeof body === "object" && body !== null && "error" in body
      ? (body as { error: unknown }).error
      : body;
  const parsed = StructuredErrorSchema.safeParse(candidate);
  if (parsed.success) return new ServiceError(parsed.data, status);
  return new ServiceError(
    {
      code: `http_${status}`,
      message: `The local service returned an unexpected error (HTTP ${status}).`,
      details: null,
      currentRevision: null,
    },
    status,
  );
}

export function toServiceError(error: unknown): ServiceError {
  if (error instanceof ServiceError) return error;
  return clientError(
    CLIENT_ERROR_CODES.networkUnavailable,
    "The local service could not be reached. Check that OpenCut is still running.",
  );
}
