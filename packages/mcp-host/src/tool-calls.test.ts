import type { McpToolDescriptorV1, ToolCallStatus } from "@opencut/contracts";
import { describe, expect, it } from "vitest";

import { classifyToolCall, inputsCarryContent, isSensitive, words } from "./risk.js";
import {
  canTransition,
  checkToolInputs,
  findPrototypeKey,
  prototypeKeyProblem,
  containsSecret,
  isTerminal,
  MAX_RESULT_BYTES,
  summarizeResult,
} from "./tool-calls.js";

function tool(
  name: string,
  hints: Partial<McpToolDescriptorV1["hints"]> = {},
  purpose = "Does something.",
): McpToolDescriptorV1 {
  return {
    serverId: "server-1",
    name,
    purpose,
    inputSchema: { type: "object" },
    hints: { readOnly: null, destructive: null, idempotent: null, openWorld: null, ...hints },
  };
}

describe("risk classification", () => {
  it("splits tool names into words", () => {
    expect(words("uploadVideo")).toEqual(["upload", "video"]);
    expect(words("get-post_comments")).toEqual(["get", "post", "comments"]);
  });

  it("treats a call as read-only only when everything agrees", () => {
    expect(classifyToolCall(tool("lookup_definition", { readOnly: true }), {}).risk).toBe(
      "read_only",
    );
    // No hint: assume it may change data.
    expect(classifyToolCall(tool("lookup_definition"), {}).risk).toBe("external_write");
    // Hints cannot lower the risk a name or input suggests.
    expect(classifyToolCall(tool("delete_file", { readOnly: true }), {}).risk).toBe(
      "external_write",
    );
    expect(classifyToolCall(tool("search", { readOnly: true, destructive: true }), {}).risk).toBe(
      "external_write",
    );
    expect(classifyToolCall(tool("publish_video", { readOnly: true }), {}).risk).toBe("publish");
    expect(classifyToolCall(tool("buyCredits", { readOnly: true }), {}).risk).toBe("purchase");
    expect(
      classifyToolCall(tool("search", { readOnly: true }, "Search, then pay for results"), {}).risk,
    ).toBe("purchase");
    expect(classifyToolCall(tool("upload_asset", { readOnly: true }), {}).risk).toBe("upload");
    expect(
      classifyToolCall(tool("search", { readOnly: true }), { file: "/Users/me/lesson.mp4" }).risk,
    ).toBe("upload");
  });

  it("detects content and local paths anywhere in the inputs", () => {
    expect(inputsCarryContent({ query: "fractions" })).toBe(false);
    expect(inputsCarryContent({ nested: [{ path: "C:\\lessons\\a.mp4" }] })).toBe(true);
    expect(inputsCarryContent({ image: "data:image/png;base64,AAAA" })).toBe(true);
    expect(inputsCarryContent({ text: "x".repeat(5_000) })).toBe(true);
    expect(isSensitive("read_only")).toBe(false);
    for (const risk of ["external_write", "upload", "purchase", "publish"] as const) {
      expect(isSensitive(risk)).toBe(true);
    }
  });
});

describe("tool call states", () => {
  it("allows only the designed transitions", () => {
    const all: ToolCallStatus[] = [
      "proposed",
      "awaiting_approval",
      "approved",
      "denied",
      "running",
      "succeeded",
      "failed",
      "cancelled",
    ];
    const allowed = all.flatMap((from) =>
      all.filter((to) => canTransition(from, to)).map((to) => `${from}->${to}`),
    );
    expect(allowed).toEqual([
      "proposed->awaiting_approval",
      "proposed->approved",
      "proposed->failed",
      "proposed->cancelled",
      "awaiting_approval->approved",
      "awaiting_approval->denied",
      "awaiting_approval->failed",
      "awaiting_approval->cancelled",
      "approved->running",
      "approved->failed",
      "approved->cancelled",
      "running->succeeded",
      "running->failed",
      "running->cancelled",
    ]);
    expect(all.filter(isTerminal)).toEqual(["denied", "succeeded", "failed", "cancelled"]);
    // Nothing reaches running without approval.
    expect(all.filter((from) => canTransition(from, "running"))).toEqual(["approved"]);
  });
});

describe("tool inputs and results", () => {
  const schema = {
    type: "object",
    properties: { term: { type: "string" }, limit: { type: ["integer", "null"] } },
    required: ["term"],
    additionalProperties: false,
  };

  it("checks inputs against the tool's description", () => {
    expect(checkToolInputs(schema, { term: "ratio" })).toBeNull();
    expect(checkToolInputs(schema, { term: "ratio", limit: null })).toBeNull();
    expect(checkToolInputs(schema, {})).toBe('The input "term" is required.');
    expect(checkToolInputs(schema, { term: 1 })).toBe('The input "term" has the wrong type.');
    expect(checkToolInputs(schema, { term: "a", limit: 1.5 })).toBe(
      'The input "limit" has the wrong type.',
    );
    expect(checkToolInputs(schema, { term: "a", extra: true })).toBe(
      'The tool does not accept the input "extra".',
    );
    expect(checkToolInputs({ type: "object" }, { anything: [1] })).toBeNull();
    // A "__proto__" key would be dropped on the way, so the call is refused instead.
    const nested = JSON.parse('{"a":[{"__proto__":0}]}') as Record<string, never>;
    expect(prototypeKeyProblem(nested)).toBe(
      'The input inputs.a[0].__proto__ uses the reserved name "__proto__", which OpenCut cannot send unchanged.',
    );
    expect(findPrototypeKey({ a: { b: [1, { c: "__proto__" }] } })).toBeNull();
  });

  it("finds Credentials in nested values and keys", () => {
    expect(containsSecret({ a: [{ b: "x tok-1234 y" }] }, ["tok-1234"])).toBe(true);
    expect(containsSecret({ "tok-1234": 1 }, ["tok-1234"])).toBe(true);
    expect(containsSecret({ a: "safe" }, ["tok-1234"])).toBe(false);
  });

  it("keeps redacted text and structured content, and limits size", () => {
    expect(
      summarizeResult(
        {
          content: [
            { type: "text", text: "key tok-1234" },
            { type: "image", data: "AAAA", mimeType: "image/png" },
          ],
          structuredContent: { token: "tok-1234", count: 2 },
        },
        ["tok-1234"],
      ),
    ).toEqual({
      content: [
        { type: "text", text: "key [redacted]" },
        { type: "image", omitted: true },
      ],
      structuredContent: { token: "[redacted]", count: 2 },
    });
    const large = summarizeResult({ content: [{ type: "text", text: "y".repeat(40_000) }] }, []);
    expect(large).toMatchObject({ truncated: true });
    expect(JSON.stringify(large).length).toBeLessThan(MAX_RESULT_BYTES + 200);
  });
});
