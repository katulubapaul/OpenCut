import type { JsonValue } from "@opencut/contracts";
import {
  DOMAIN_ERROR_CODES,
  TimelineDomainError,
  type DomainErrorCode,
} from "@opencut/timeline-core";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";

/** HTTP statuses for timeline-core domain errors. The domain code is returned unchanged. */
const DOMAIN_ERROR_STATUS: Readonly<Record<DomainErrorCode, number>> = {
  [DOMAIN_ERROR_CODES.revisionConflict]: 409,
  [DOMAIN_ERROR_CODES.idempotencyKeyConflict]: 409,
  [DOMAIN_ERROR_CODES.commandIdConflict]: 409,
  [DOMAIN_ERROR_CODES.revisionLimitExceeded]: 409,
  [DOMAIN_ERROR_CODES.invalidEditCommand]: 422,
  [DOMAIN_ERROR_CODES.variantNotFound]: 422,
  [DOMAIN_ERROR_CODES.trackNotFound]: 422,
  [DOMAIN_ERROR_CODES.clipNotFound]: 422,
  [DOMAIN_ERROR_CODES.assetNotFound]: 422,
  [DOMAIN_ERROR_CODES.duplicateEntityId]: 422,
  [DOMAIN_ERROR_CODES.incompatibleTrack]: 422,
  [DOMAIN_ERROR_CODES.invalidTimeRange]: 422,
  [DOMAIN_ERROR_CODES.sourceRangeExceeded]: 422,
  [DOMAIN_ERROR_CODES.unsupportedCommand]: 422,
};

function toJsonDetails(details: Readonly<Record<string, unknown>>): JsonValue | null {
  if (Object.keys(details).length === 0) {
    return null;
  }
  try {
    return JSON.parse(JSON.stringify(details)) as JsonValue;
  } catch {
    return null;
  }
}

/** Converts a timeline-core domain error into a client-safe structured error. */
export function domainErrorToServiceError(error: TimelineDomainError): ServiceError {
  return new ServiceError(DOMAIN_ERROR_STATUS[error.code] ?? 422, error.code, error.message, {
    details: toJsonDetails(error.details),
    currentRevision: error.currentRevision,
  });
}

/** Rethrows domain errors as ServiceErrors and leaves every other error untouched. */
export function mapDomainError(error: unknown): unknown {
  return error instanceof TimelineDomainError ? domainErrorToServiceError(error) : error;
}

export function revisionConflict(expectedRevision: number, currentRevision: number): ServiceError {
  return new ServiceError(
    409,
    SERVICE_ERROR_CODES.revisionConflict,
    `Expected Project revision ${String(expectedRevision)}, but the current revision is ${String(currentRevision)}.`,
    { details: { expectedRevision, actualRevision: currentRevision }, currentRevision },
  );
}

export function projectNotFound(): ServiceError {
  return new ServiceError(404, SERVICE_ERROR_CODES.projectNotFound, "The project does not exist.");
}

export function projectDataInvalid(currentRevision: number | null = null): ServiceError {
  return new ServiceError(
    500,
    SERVICE_ERROR_CODES.projectDataInvalid,
    "The stored project data could not be read. No changes were made.",
    { currentRevision },
  );
}
