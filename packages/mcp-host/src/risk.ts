import type { JsonValue, McpToolDescriptorV1, ToolRisk } from "@opencut/contracts";

/*
 * Local risk policy for Tool Calls (Requirement 5.4, design: "The Risk Classifier applies
 * a local policy to tool metadata and proposed inputs").
 *
 * A Sensitive Tool Call uploads content, writes external data, spends money, publishes
 * content, or changes an external account. Everything except `read_only` is sensitive
 * and waits at an Approval Gate.
 *
 * Tool names, purposes, and hints come from the server and are untrusted, so the policy
 * only ever uses them to raise the risk. A call is `read_only` only when the server marks
 * the tool read-only and not destructive, and neither the tool's name, its purpose, nor
 * the inputs suggest anything else. Unknown tools default to `external_write`.
 */

export interface RiskAssessment {
  readonly risk: ToolRisk;
  /** Plain-language reason, shown with the call. */
  readonly reason: string;
}

const PURCHASE = new Set([
  "buy",
  "purchase",
  "pay",
  "payment",
  "payments",
  "checkout",
  "order",
  "subscribe",
  "charge",
  "billing",
  "invoice",
  "donate",
  "tip",
]);
const PUBLISH = new Set([
  "publish",
  "post",
  "tweet",
  "share",
  "broadcast",
  "golive",
  "live",
  "release",
  "schedule",
]);
const UPLOAD = new Set(["upload", "uploads", "attach", "attachment", "import", "sync", "transfer"]);
const WRITE = new Set([
  "create",
  "update",
  "delete",
  "remove",
  "write",
  "set",
  "edit",
  "modify",
  "send",
  "insert",
  "put",
  "patch",
  "move",
  "rename",
  "add",
  "archive",
  "save",
  "submit",
  "replace",
  "account",
  "login",
  "logout",
  "password",
  "invite",
  "grant",
  "revoke",
  "follow",
  "unfollow",
  "like",
  "comment",
  "reply",
  "message",
  "email",
  "mail",
]);

/** Long strings are treated as content being uploaded. */
export const UPLOAD_STRING_LENGTH = 4_096;

/** Splits `uploadVideo`, `upload_video`, and `upload-video` into lowercase words. */
export function words(text: string): string[] {
  return text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

function looksLikeContent(value: string): boolean {
  return (
    value.length > UPLOAD_STRING_LENGTH ||
    /^data:/i.test(value) ||
    /^file:/i.test(value) ||
    /^(\/|~\/|[A-Za-z]:[\\/]|\\\\)/.test(value)
  );
}

/** Whether any string in the inputs looks like file content or a local file path. */
export function inputsCarryContent(inputs: JsonValue): boolean {
  const stack: JsonValue[] = [inputs];
  while (stack.length > 0) {
    const item = stack.pop();
    if (typeof item === "string") {
      if (looksLikeContent(item)) return true;
    } else if (Array.isArray(item)) {
      stack.push(...item);
    } else if (typeof item === "object" && item !== null) {
      stack.push(...Object.values(item));
    }
  }
  return false;
}

export function classifyToolCall(tool: McpToolDescriptorV1, inputs: JsonValue): RiskAssessment {
  const nameWords = new Set(words(tool.name));
  const purposeWords = new Set(words(tool.purpose));
  const any = (set: ReadonlySet<string>, from: ReadonlySet<string>) =>
    [...from].some((word) => set.has(word));

  if (any(PURCHASE, nameWords) || any(PURCHASE, purposeWords)) {
    return { risk: "purchase", reason: "This tool may spend money." };
  }
  if (any(PUBLISH, nameWords)) {
    return { risk: "publish", reason: "This tool may publish content." };
  }
  if (any(UPLOAD, nameWords) || inputsCarryContent(inputs)) {
    return {
      risk: "upload",
      reason: "This call may upload content, such as a file or a large block of text.",
    };
  }
  if (any(WRITE, nameWords)) {
    return {
      risk: "external_write",
      reason: "This tool may change data or an account outside OpenCut.",
    };
  }
  if (tool.hints.destructive === true) {
    return {
      risk: "external_write",
      reason: "The server says this tool may delete or overwrite data.",
    };
  }
  if (tool.hints.readOnly !== true) {
    return {
      risk: "external_write",
      reason:
        "The server does not say this tool is read-only, so OpenCut treats it as one that may change data.",
    };
  }
  return { risk: "read_only", reason: "The server marks this tool as read-only." };
}

export function isSensitive(risk: ToolRisk): boolean {
  return risk !== "read_only";
}
