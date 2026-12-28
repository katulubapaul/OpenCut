import type { JsonValue, ToolCallStatus } from "@opencut/contracts";

import { redactValue } from "./redaction.js";

/*
 * Tool Call state machine and input and output handling (Requirements 5.3–5.8).
 *
 *   proposed -> awaiting_approval -> approved -> running -> succeeded | failed
 *            \-> approved (read-only calls)  \-> denied
 *
 * Any state before a terminal one may also move to `failed` (revocation, restart) or
 * `cancelled` (the Creator stopped it). `denied`, `succeeded`, `failed`, and `cancelled`
 * are final.
 */

const TRANSITIONS: Readonly<Record<ToolCallStatus, readonly ToolCallStatus[]>> = {
  proposed: ["awaiting_approval", "approved", "failed", "cancelled"],
  awaiting_approval: ["approved", "denied", "failed", "cancelled"],
  approved: ["running", "failed", "cancelled"],
  running: ["succeeded", "failed", "cancelled"],
  denied: [],
  succeeded: [],
  failed: [],
  cancelled: [],
};

export function canTransition(from: ToolCallStatus, to: ToolCallStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function isTerminal(status: ToolCallStatus): boolean {
  return TRANSITIONS[status].length === 0;
}

export const TOOL_CALL_ERROR_CODES = {
  toolUnknown: "MCP_TOOL_UNKNOWN",
  inputInvalid: "MCP_INPUT_INVALID",
  inputContainsCredential: "MCP_INPUT_CONTAINS_CREDENTIAL",
  timeout: "MCP_TOOL_TIMEOUT",
  toolError: "MCP_TOOL_ERROR",
  callFailed: "MCP_TOOL_CALL_FAILED",
  consentRevoked: "MCP_CONSENT_REVOKED",
  serverRemoved: "MCP_SERVER_REMOVED",
  interrupted: "MCP_TOOL_CALL_INTERRUPTED",
  cancelled: "MCP_TOOL_CALL_CANCELLED",
} as const;

export const TOOL_CALL_FAILURE_MESSAGES: Readonly<Record<string, string>> = {
  [TOOL_CALL_ERROR_CODES.timeout]:
    "The tool did not finish in time. Nothing that depends on it was changed.",
  [TOOL_CALL_ERROR_CODES.toolError]:
    "The tool reported an error. Nothing that depends on it was changed.",
  [TOOL_CALL_ERROR_CODES.callFailed]:
    "The tool call failed. Nothing that depends on it was changed.",
  [TOOL_CALL_ERROR_CODES.consentRevoked]:
    "Access to this server was turned off for the project, so the call was stopped. Nothing that depends on it was changed.",
  [TOOL_CALL_ERROR_CODES.serverRemoved]: "The server was removed, so the call was stopped.",
  [TOOL_CALL_ERROR_CODES.interrupted]:
    "OpenCut closed while this call was in progress. It was not run again; propose it again if it is still needed.",
  [TOOL_CALL_ERROR_CODES.cancelled]: "The call was cancelled.",
};

export function failureMessage(code: string): string {
  return TOOL_CALL_FAILURE_MESSAGES[code] ?? "The tool call failed.";
}

/**
 * Checks inputs against the parts of a tool's JSON Schema that matter for safety and
 * clear errors: an object, required properties present, no unknown properties when the
 * schema forbids them, and the declared JSON type of each known property. The server
 * still validates fully.
 */
/**
 * The first object key named "__proto__" anywhere in a JSON value, as a path, or null.
 * JavaScript treats that key specially, and OpenCut's schemas drop it, so a call that
 * uses it would be stored and sent without it. Such calls are refused instead.
 */
export function prototypeKeyProblem(value: unknown): string | null {
  const path = findPrototypeKey(value);
  return path === null
    ? null
    : `The input ${path} uses the reserved name "__proto__", which OpenCut cannot send unchanged.`;
}

/** The path of the first "__proto__" object key in a JSON value, or null. */
export function findPrototypeKey(value: unknown, path = "inputs"): string | null {
  if (typeof value !== "object" || value === null) return null;
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = findPrototypeKey(item, `${path}[${String(index)}]`);
      if (found !== null) return found;
    }
    return null;
  }
  for (const key of Object.keys(value)) {
    if (key === "__proto__") return `${path}.__proto__`;
    const found = findPrototypeKey((value as Record<string, unknown>)[key], `${path}.${key}`);
    if (found !== null) return found;
  }
  return null;
}

export function checkToolInputs(
  schema: JsonValue,
  inputs: Readonly<Record<string, JsonValue>>,
): string | null {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) return null;
  const properties =
    typeof schema["properties"] === "object" &&
    schema["properties"] !== null &&
    !Array.isArray(schema["properties"])
      ? schema["properties"]
      : {};
  const required = Array.isArray(schema["required"])
    ? schema["required"].filter((name): name is string => typeof name === "string")
    : [];
  for (const name of required) {
    if (!(name in inputs)) return `The input "${name}" is required.`;
  }
  for (const [name, value] of Object.entries(inputs)) {
    const property = properties[name];
    if (property === undefined) {
      if (schema["additionalProperties"] === false)
        return `The tool does not accept the input "${name}".`;
      continue;
    }
    if (typeof property !== "object" || property === null || Array.isArray(property)) continue;
    const declared = property["type"];
    const types = Array.isArray(declared)
      ? declared
      : typeof declared === "string"
        ? [declared]
        : [];
    if (types.length > 0 && !types.some((type) => matchesType(type, value))) {
      return `The input "${name}" has the wrong type.`;
    }
  }
  return null;
}

function matchesType(type: JsonValue, value: JsonValue): boolean {
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    case "array":
      return Array.isArray(value);
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    default:
      return true;
  }
}

/** Whether redaction would change the value, meaning it contains a Credential. */
export function containsSecret(value: unknown, secrets: readonly string[]): boolean {
  return JSON.stringify(redactValue(value, secrets)) !== JSON.stringify(value);
}

export const MAX_RESULT_BYTES = 16_384;

interface RawContent {
  readonly type?: unknown;
  readonly text?: unknown;
}

/**
 * Turns a tool result into a redacted, size-limited record for the history. Only text
 * and structured content are kept; images, audio, and resources are described, not
 * stored. The result is untrusted data and is shown as text only.
 */
export function summarizeResult(raw: unknown, secrets: readonly string[]): JsonValue {
  const result = (typeof raw === "object" && raw !== null ? raw : {}) as {
    content?: unknown;
    structuredContent?: unknown;
  };
  const content = Array.isArray(result.content) ? (result.content as RawContent[]) : [];
  const summary: Record<string, JsonValue> = {
    content: content.map((item) =>
      item.type === "text" && typeof item.text === "string"
        ? { type: "text", text: item.text }
        : {
            type: typeof item.type === "string" ? item.type.slice(0, 40) : "unknown",
            omitted: true,
          },
    ),
  };
  if (typeof result.structuredContent === "object" && result.structuredContent !== null) {
    summary["structuredContent"] = result.structuredContent as JsonValue;
  }
  const redacted = redactValue(summary, secrets) as JsonValue;
  const text = JSON.stringify(redacted);
  if (text.length <= MAX_RESULT_BYTES) return redacted;
  return {
    truncated: true,
    preview: text.slice(0, MAX_RESULT_BYTES),
    note: "The result was too large to keep in full.",
  };
}
