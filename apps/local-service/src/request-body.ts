import type { IncomingMessage } from "node:http";

import type { JsonValue } from "@opencut/contracts";
import type { ZodType, ZodTypeDef } from "zod";

import { SERVICE_ERROR_CODES, ServiceError } from "./errors.js";

export const DEFAULT_BODY_LIMIT_BYTES = 1024 * 1024;

export type RequestSchema<T> = ZodType<T, ZodTypeDef, unknown>;

function isJsonContentType(header: string | undefined): boolean {
  if (header === undefined) {
    return false;
  }

  const [mediaType] = header.split(";");
  return mediaType?.trim().toLowerCase() === "application/json";
}

/** Reads the raw request body, enforcing a byte limit before buffering more data. */
export async function readRequestBody(
  request: IncomingMessage,
  limitBytes: number,
): Promise<Buffer> {
  const declaredLength = request.headers["content-length"];
  if (declaredLength !== undefined && Number(declaredLength) > limitBytes) {
    throw payloadTooLarge(limitBytes);
  }

  const chunks: Buffer[] = [];
  let received = 0;

  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    received += buffer.byteLength;
    if (received > limitBytes) {
      throw payloadTooLarge(limitBytes);
    }
    chunks.push(buffer);
  }

  return Buffer.concat(chunks);
}

function payloadTooLarge(limitBytes: number): ServiceError {
  return new ServiceError(
    413,
    SERVICE_ERROR_CODES.payloadTooLarge,
    "The request body is too large.",
    {
      details: { limitBytes },
      headers: { Connection: "close" },
    },
  );
}

/**
 * Validates request JSON against a versioned contract schema. Validation details list
 * the failing paths and messages but never echo submitted values, which may be secret.
 */
export function parseRequestJson<T>(schema: RequestSchema<T>, value: unknown): T {
  const result = schema.safeParse(value);

  if (!result.success) {
    const issues: JsonValue[] = result.error.issues.map((issue) => ({
      path: issue.path.map((segment) => (typeof segment === "number" ? segment : String(segment))),
      code: issue.code,
      message: issue.message,
    }));

    throw new ServiceError(
      400,
      SERVICE_ERROR_CODES.invalidRequest,
      "The request body does not match the expected schema.",
      { details: { issues } },
    );
  }

  return result.data;
}

/**
 * Reads and validates a JSON body. When `schema` is undefined the body must be empty.
 */
export async function readJsonBody<T>(
  request: IncomingMessage,
  schema: RequestSchema<T> | undefined,
  limitBytes: number,
): Promise<T | undefined> {
  const raw = await readRequestBody(request, limitBytes);

  if (schema === undefined) {
    if (raw.byteLength > 0) {
      throw new ServiceError(
        400,
        SERVICE_ERROR_CODES.invalidRequest,
        "This endpoint does not accept a request body.",
      );
    }
    return undefined;
  }

  if (!isJsonContentType(request.headers["content-type"])) {
    throw new ServiceError(
      415,
      SERVICE_ERROR_CODES.unsupportedMediaType,
      "Request bodies must use the application/json content type.",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new ServiceError(
      400,
      SERVICE_ERROR_CODES.invalidJson,
      "The request body is not valid JSON.",
    );
  }

  return parseRequestJson(schema, parsed);
}
