import type { JsonValue, McpToolDescriptorV1 } from "@opencut/contracts";

/*
 * Tool metadata comes from the server and is untrusted (Requirement 5.2, design: "treat
 * MCP schemas … as untrusted data"). Discovery keeps at most MAX_TOOLS tools with names
 * that are safe identifiers, strips control characters from purposes and limits their
 * length, keeps input schemas only up to a size limit, and records declared hints as
 * hints only.
 */

export const MAX_TOOLS = 200;
export const MAX_PURPOSE_LENGTH = 500;
export const MAX_SCHEMA_BYTES = 32_768;
const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;

export interface RawTool {
  readonly name?: unknown;
  readonly title?: unknown;
  readonly description?: unknown;
  readonly inputSchema?: unknown;
  readonly annotations?: unknown;
}

export interface DiscoveryResult {
  readonly tools: McpToolDescriptorV1[];
  /** Tools left out, with plain reasons. */
  readonly skipped: { readonly name: string; readonly reason: string }[];
}

function plainText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return Array.from(value)
    .filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      // Control characters and bidirectional overrides, which can disguise text.
      return !(
        code < 0x20 ||
        code === 0x7f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
      );
    })
    .join("")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
}

function hint(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function jsonCopy(value: unknown): JsonValue | null {
  try {
    const text = JSON.stringify(value);
    if (text === undefined || text.length > MAX_SCHEMA_BYTES) return null;
    return JSON.parse(text) as JsonValue;
  } catch {
    return null;
  }
}

export function sanitizeTools(serverId: string, raw: readonly RawTool[]): DiscoveryResult {
  const tools: McpToolDescriptorV1[] = [];
  const skipped: { name: string; reason: string }[] = [];
  const seen = new Set<string>();
  for (const tool of raw) {
    const name = typeof tool.name === "string" ? tool.name : "";
    const shown = plainText(name, 128) || "(unnamed)";
    if (!TOOL_NAME.test(name)) {
      skipped.push({ name: shown, reason: "The tool name is not a plain identifier." });
      continue;
    }
    if (seen.has(name)) {
      skipped.push({ name: shown, reason: "The server listed this tool more than once." });
      continue;
    }
    if (tools.length >= MAX_TOOLS) {
      skipped.push({ name: shown, reason: `Only the first ${String(MAX_TOOLS)} tools are shown.` });
      continue;
    }
    const inputSchema = jsonCopy(tool.inputSchema ?? { type: "object" });
    if (inputSchema === null) {
      skipped.push({
        name: shown,
        reason: "The tool's input description is too large or not valid.",
      });
      continue;
    }
    seen.add(name);
    const annotations = (
      typeof tool.annotations === "object" && tool.annotations !== null ? tool.annotations : {}
    ) as Record<string, unknown>;
    const purpose =
      plainText(tool.description, MAX_PURPOSE_LENGTH) ||
      plainText(tool.title, MAX_PURPOSE_LENGTH) ||
      "The server did not describe this tool.";
    tools.push({
      serverId,
      name,
      purpose,
      inputSchema,
      hints: {
        readOnly: hint(annotations["readOnlyHint"]),
        destructive: hint(annotations["destructiveHint"]),
        idempotent: hint(annotations["idempotentHint"]),
        openWorld: hint(annotations["openWorldHint"]),
      },
    });
  }
  return { tools, skipped };
}
