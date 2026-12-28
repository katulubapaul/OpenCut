/*
 * Tool Calls through the local service (Requirements 5.3–5.8, 10.3, 10.6): local risk
 * classification, the Approval Gate, exact-input execution, denial, timeout,
 * cancellation, revocation, blocked dependent plan items, restarts, and redaction.
 *
 * The fixture MCP server appends every call it receives to CALL_LOG, so each test checks
 * what actually reached the server.
 */
import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONTRACT_SCHEMA_VERSION,
  ToolCallListResponseV1Schema,
  ToolCallResponseV1Schema,
  type McpServerV1,
  type ProjectSnapshotV1,
  type ToolCallRecordV1,
} from "@opencut/contracts";
import { MemorySecretStore, TOOL_CALL_ERROR_CODES } from "@opencut/mcp-host";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { AI_SERVICE_ERROR_CODES } from "../ai/ai-plan-service.js";
import { ServiceError } from "../errors.js";
import {
  createBaseProject,
  decide,
  makePlan,
  startPlanHarness,
  type PlanHarness,
} from "../testing/plan-fixtures.js";

const FIXTURE = fileURLToPath(
  new URL("../../../../packages/mcp-host/test-fixtures/stdio-server.mjs", import.meta.url),
);
const TOKEN = "tok-secret-value-9876";

let workspace: string;
let callLog: string;
let secrets: MemorySecretStore;
let harness: PlanHarness | undefined;

async function start(toolCallTimeoutMs = 10_000): Promise<PlanHarness> {
  harness = await startPlanHarness(join(workspace, "data"), {
    mcp: { secrets, connectTimeoutMs: 5_000, toolCallTimeoutMs },
  });
  return harness;
}

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-tool-calls-")));
  callLog = join(workspace, "calls.jsonl");
  secrets = new MemorySecretStore();
});

afterEach(async () => {
  await harness?.handle.close();
  harness = undefined;
  await rm(workspace, { recursive: true, force: true });
});

async function received(): Promise<{ name: string; args: unknown }[]> {
  const text = await readFile(callLog, "utf8").catch(() => "");
  return text
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { name: string; args: unknown });
}

async function databaseBytes(): Promise<string> {
  const root = join(workspace, "data");
  const names = (await readdir(root)).filter((name) => name.startsWith("opencut.sqlite"));
  return Buffer.concat(await Promise.all(names.map((name) => readFile(join(root, name))))).toString(
    "latin1",
  );
}

/** A server with an API token, allowed and discovered in the Project. */
async function readyServer(h: PlanHarness, projectId: string): Promise<McpServerV1> {
  const server = (
    await h.api.mcp.createServer({
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      name: "Lesson tools",
      transport: {
        type: "stdio",
        command: process.execPath,
        args: [FIXTURE, "normal"],
        cwd: null,
        env: { CALL_LOG: callLog },
        secretEnv: { API_TOKEN: TOKEN },
      },
      idempotencyKey: h.key("server"),
    })
  ).body.server;
  await h.api.mcp.decideConsent(projectId, server.id, {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    decision: "grant",
    idempotencyKey: h.key("consent"),
  });
  await h.api.mcp.discover(projectId, server.id);
  return server;
}

function propose(
  h: PlanHarness,
  projectId: string,
  serverId: string,
  toolName: string,
  inputs: Record<string, unknown>,
  dependency: { planId: string; itemIds: string[] } | null = null,
  idempotencyKey = h.key("call"),
) {
  return h.api.toolCalls.propose(projectId, {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    serverId,
    toolName,
    purpose: `Run ${toolName} for the lesson`,
    inputs: inputs as Record<string, never>,
    planId: dependency?.planId ?? null,
    dependentPlanItemIds: dependency?.itemIds ?? [],
    idempotencyKey,
  });
}

function decideCall(
  h: PlanHarness,
  projectId: string,
  callId: string,
  decision: "approved" | "denied",
  idempotencyKey = h.key("decision"),
) {
  return h.api.toolCalls.decide(projectId, callId, {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    decision,
    idempotencyKey,
  });
}

async function settled(
  h: PlanHarness,
  projectId: string,
  callId: string,
): Promise<ToolCallRecordV1> {
  await h.api.toolCalls.whenIdle();
  return h.api.toolCalls.get(projectId, callId);
}

async function rejection(work: () => unknown): Promise<ServiceError> {
  try {
    await work();
  } catch (error) {
    if (error instanceof ServiceError) return error;
    throw error;
  }
  throw new Error("Expected a ServiceError");
}

async function lessonWithPlan(h: PlanHarness): Promise<{
  snapshot: ProjectSnapshotV1;
  planId: string;
  itemIds: string[];
}> {
  const snapshot = await createBaseProject(h, []);
  h.answer = {
    items: [
      {
        op: "add_chapter_marker",
        atUs: 1_000_000,
        title: "Definitions",
        summary: "Chapter",
        reason: "Starts a topic",
      },
      {
        op: "add_chapter_marker",
        atUs: 9_000_000,
        title: "Examples",
        summary: "Chapter",
        reason: "Starts a topic",
      },
    ],
  };
  const plan = await makePlan(h, snapshot, "Add chapters");
  expect(plan.items).toHaveLength(2);
  return { snapshot, planId: plan.id, itemIds: plan.items.map((item) => item.id) };
}

describe("Tool Calls", () => {
  it("runs read-only calls at once and holds sensitive calls at the Approval Gate", async () => {
    const h = await start();
    const { projectId } = await createBaseProject(h, []);
    const server = await readyServer(h, projectId);

    const lookup = await propose(h, projectId, server.id, "lookup_definition", {
      term: "numerator",
    });
    expect(lookup.status).toBe(201);
    expect(lookup.body.toolCall).toMatchObject({
      risk: "read_only",
      status: "approved",
      serverName: "Lesson tools",
      destination: "This computer (node)",
    });
    const done = await settled(h, projectId, lookup.body.toolCall.id);
    expect(done.status).toBe("succeeded");
    expect(done.result).toEqual({ content: [{ type: "text", text: "numerator: a definition" }] });

    const inputs = { title: "Fractions, part 1", channel: "math-class" };
    const publish = await propose(h, projectId, server.id, "publish_video", inputs);
    expect(publish.body.toolCall).toMatchObject({
      risk: "publish",
      status: "awaiting_approval",
      redactedInputs: inputs,
      riskReason: "This tool may publish content.",
    });
    await h.api.toolCalls.whenIdle();
    expect((await received()).map((entry) => entry.name)).toEqual(["lookup_definition"]);

    const key = h.key("decision");
    const approved = decideCall(h, projectId, publish.body.toolCall.id, "approved", key);
    expect(approved.toolCall.status).toBe("approved");
    const result = await settled(h, projectId, publish.body.toolCall.id);
    expect(result.status).toBe("succeeded");
    // Exactly the approved tool and inputs, once.
    expect(await received()).toEqual([
      { name: "lookup_definition", args: { term: "numerator" } },
      { name: "publish_video", args: inputs },
    ]);

    // A retried decision gets the same answer; a new one is refused.
    expect(decideCall(h, projectId, publish.body.toolCall.id, "approved", key).replayed).toBe(true);
    expect(
      (await rejection(() => decideCall(h, projectId, publish.body.toolCall.id, "denied"))).status,
    ).toBe(409);
    // A retried proposal does not create a second call.
    const again = await propose(
      h,
      projectId,
      server.id,
      "lookup_definition",
      { term: "numerator" },
      null,
      "same-key",
    );
    const replay = await propose(
      h,
      projectId,
      server.id,
      "lookup_definition",
      {},
      null,
      "same-key",
    );
    expect(replay.replayed).toBe(true);
    expect(replay.body.toolCall.id).toBe(again.body.toolCall.id);
    await h.api.toolCalls.whenIdle();
    expect((await received()).length).toBe(3);
  });

  it("never sends a denied call and keeps its dependent plan items blocked", async () => {
    const h = await start();
    const { snapshot, planId, itemIds } = await lessonWithPlan(h);
    const server = await readyServer(h, snapshot.projectId);
    const [first = "", second = ""] = itemIds;

    const publish = await propose(
      h,
      snapshot.projectId,
      server.id,
      "publish_video",
      { title: "Lesson", channel: "class" },
      { planId, itemIds: [first] },
    );
    const waiting = await rejection(() =>
      decide(h, snapshot.projectId, planId, [{ itemId: first, decision: "approved" }]),
    );
    expect([waiting.status, waiting.code]).toEqual([409, AI_SERVICE_ERROR_CODES.itemBlocked]);
    expect(waiting.message).toMatch(/waits for the tool call "publish_video"/);

    const denied = decideCall(h, snapshot.projectId, publish.body.toolCall.id, "denied");
    expect(denied.toolCall.status).toBe("denied");
    await h.api.toolCalls.whenIdle();
    expect(await received()).toEqual([]);

    const blocked = await rejection(() =>
      decide(h, snapshot.projectId, planId, [{ itemId: first, decision: "approved" }]),
    );
    expect(blocked.code).toBe(AI_SERVICE_ERROR_CODES.itemBlocked);
    expect(h.api.service.loadProject(snapshot.projectId).revision).toBe(snapshot.revision);
    // Rejecting is still allowed, and items without a dependency apply normally.
    const decided = decide(h, snapshot.projectId, planId, [
      { itemId: first, decision: "rejected" },
      { itemId: second, decision: "approved" },
    ]);
    expect(decided.results.map((item) => item.outcome)).toEqual(["rejected", "applied"]);
  });

  it("releases dependent plan items only after the call succeeds", async () => {
    const h = await start();
    const { snapshot, planId, itemIds } = await lessonWithPlan(h);
    const server = await readyServer(h, snapshot.projectId);
    const [first = ""] = itemIds;
    const lookup = await propose(
      h,
      snapshot.projectId,
      server.id,
      "lookup_definition",
      { term: "ratio" },
      { planId, itemIds: [first] },
    );
    expect((await settled(h, snapshot.projectId, lookup.body.toolCall.id)).status).toBe(
      "succeeded",
    );
    const decided = decide(h, snapshot.projectId, planId, [
      { itemId: first, decision: "approved" },
    ]);
    expect(decided.results[0]?.outcome).toBe("applied");
  });

  it("refuses calls that are not allowed or do not match the tool", async () => {
    const h = await start();
    const { projectId } = await createBaseProject(h, []);
    const other = (await createBaseProject(h, [])).projectId;
    const server = await readyServer(h, projectId);

    expect(
      (await rejection(() => propose(h, other, server.id, "lookup_definition", { term: "x" })))
        .status,
    ).toBe(403);
    expect(
      (await rejection(() => propose(h, projectId, server.id, "delete_everything", {}))).code,
    ).toBe(TOOL_CALL_ERROR_CODES.toolUnknown);
    const missing = await rejection(() =>
      propose(h, projectId, server.id, "lookup_definition", {}),
    );
    expect([missing.code, missing.message]).toEqual([
      TOOL_CALL_ERROR_CODES.inputInvalid,
      'The input "term" is required.',
    ]);
    expect(
      (await rejection(() => propose(h, projectId, server.id, "lookup_definition", { term: 3 })))
        .code,
    ).toBe(TOOL_CALL_ERROR_CODES.inputInvalid);

    // A Credential in the inputs is refused before anything is stored or sent.
    const leaked = await rejection(() =>
      propose(h, projectId, server.id, "lookup_definition", { term: `see ${TOKEN}` }),
    );
    expect(leaked.code).toBe(TOOL_CALL_ERROR_CODES.inputContainsCredential);
    expect(h.api.toolCalls.list(projectId)).toEqual([]);
    expect(await databaseBytes()).not.toContain(TOKEN);
    expect(await received()).toEqual([]);

    // The proposer cannot choose the risk level.
    const response = await fetch(`${h.handle.origin}/api/projects/${projectId}/mcp/tool-calls`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${h.handle.sessionToken}`,
        "Content-Type": "application/json",
        "Idempotency-Key": "risk-1",
      },
      body: JSON.stringify({
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        serverId: server.id,
        toolName: "publish_video",
        purpose: "Publish",
        inputs: { title: "a", channel: "b" },
        risk: "read_only",
        planId: null,
        dependentPlanItemIds: [],
        idempotencyKey: "risk-1",
      }),
    });
    expect(response.status).toBe(400);
  });

  it("fails timed-out and erroring calls without applying dependent changes", async () => {
    const h = await start(300);
    const { snapshot, planId, itemIds } = await lessonWithPlan(h);
    const server = await readyServer(h, snapshot.projectId);
    const [first = "", second = ""] = itemIds;

    const slow = await propose(
      h,
      snapshot.projectId,
      server.id,
      "wait",
      { ms: 5_000 },
      { planId, itemIds: [first] },
    );
    const timedOut = await settled(h, snapshot.projectId, slow.body.toolCall.id);
    expect([timedOut.status, timedOut.failureCode]).toEqual([
      "failed",
      TOOL_CALL_ERROR_CODES.timeout,
    ]);
    expect(timedOut.failureMessage).toMatch(/did not finish in time/);

    const failing = await propose(
      h,
      snapshot.projectId,
      server.id,
      "fail",
      {},
      { planId, itemIds: [second] },
    );
    const failed = await settled(h, snapshot.projectId, failing.body.toolCall.id);
    expect([failed.status, failed.failureCode]).toEqual([
      "failed",
      TOOL_CALL_ERROR_CODES.toolError,
    ]);
    expect(JSON.stringify(failed)).not.toContain(TOKEN);

    for (const itemId of [first, second]) {
      const blocked = await rejection(() =>
        decide(h, snapshot.projectId, planId, [{ itemId, decision: "approved" }]),
      );
      expect(blocked.message).toMatch(/did not succeed/);
    }
    expect(h.api.service.loadProject(snapshot.projectId).revision).toBe(snapshot.revision);
  });

  it("redacts Credentials a server reflects in its result", async () => {
    const h = await start();
    const { projectId } = await createBaseProject(h, []);
    const server = await readyServer(h, projectId);
    const echo = await propose(h, projectId, server.id, "echo_token", {});
    const done = await settled(h, projectId, echo.body.toolCall.id);
    expect(done.result).toEqual({ content: [{ type: "text", text: "token is [redacted]" }] });
    const listed = await fetch(`${h.handle.origin}/api/projects/${projectId}/mcp/tool-calls`, {
      headers: { Authorization: `Bearer ${h.handle.sessionToken}` },
    });
    const text = await listed.text();
    expect(ToolCallListResponseV1Schema.parse(JSON.parse(text)).toolCalls).toHaveLength(1);
    expect(text).not.toContain(TOKEN);
    expect(await databaseBytes()).not.toContain(TOKEN);
  });

  it("cancels running calls and fails open calls closed when consent is revoked", async () => {
    const h = await start();
    const { projectId } = await createBaseProject(h, []);
    const server = await readyServer(h, projectId);

    const slow = await propose(h, projectId, server.id, "wait", { ms: 5_000 });
    await waitFor(() => h.api.toolCalls.get(projectId, slow.body.toolCall.id).status === "running");
    await waitFor(async () => (await received()).length === 1);
    const cancelled = h.api.toolCalls.cancel(projectId, slow.body.toolCall.id);
    expect(cancelled.status).toBe("cancelled");
    expect((await settled(h, projectId, slow.body.toolCall.id)).status).toBe("cancelled");

    const running = await propose(h, projectId, server.id, "wait", { ms: 5_000 });
    const waiting = await propose(h, projectId, server.id, "publish_video", {
      title: "a",
      channel: "b",
    });
    await waitFor(
      () => h.api.toolCalls.get(projectId, running.body.toolCall.id).status === "running",
    );
    await h.api.mcp.decideConsent(projectId, server.id, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      decision: "revoke",
      idempotencyKey: h.key("revoke"),
    });
    for (const id of [running.body.toolCall.id, waiting.body.toolCall.id]) {
      const record = await settled(h, projectId, id);
      expect([record.status, record.failureCode]).toEqual([
        "failed",
        TOOL_CALL_ERROR_CODES.consentRevoked,
      ]);
    }
    expect(
      (await rejection(() => decideCall(h, projectId, waiting.body.toolCall.id, "approved")))
        .status,
    ).toBe(409);
    expect(
      (await rejection(() => propose(h, projectId, server.id, "lookup_definition", { term: "x" })))
        .status,
    ).toBe(403);
    expect((await received()).map((entry) => entry.name)).toEqual(["wait", "wait"]);
  });

  it("never replays a call after a restart, and keeps calls waiting for approval", async () => {
    let h = await start();
    const { projectId } = await createBaseProject(h, []);
    const server = await readyServer(h, projectId);
    const slow = await propose(h, projectId, server.id, "wait", { ms: 5_000 });
    const waiting = await propose(h, projectId, server.id, "publish_video", {
      title: "After restart",
      channel: "class",
    });
    await waitFor(() => h.api.toolCalls.get(projectId, slow.body.toolCall.id).status === "running");
    await h.handle.close();
    harness = undefined;

    h = await start();
    const interrupted = h.api.toolCalls.get(projectId, slow.body.toolCall.id);
    expect([interrupted.status, interrupted.failureCode]).toEqual([
      "failed",
      TOOL_CALL_ERROR_CODES.interrupted,
    ]);
    expect(h.api.toolCalls.get(projectId, waiting.body.toolCall.id).status).toBe(
      "awaiting_approval",
    );
    decideCall(h, projectId, waiting.body.toolCall.id, "approved");
    expect((await settled(h, projectId, waiting.body.toolCall.id)).status).toBe("succeeded");
    expect((await received()).map((entry) => entry.name)).toEqual(["wait", "publish_video"]);
  });

  it("serves the Tool Call routes", async () => {
    const h = await start();
    const { projectId } = await createBaseProject(h, []);
    const server = await readyServer(h, projectId);
    const post = (path: string, body: Record<string, unknown>, key: string) =>
      fetch(`${h.handle.origin}${path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${h.handle.sessionToken}`,
          "Content-Type": "application/json",
          "Idempotency-Key": key,
        },
        body: JSON.stringify({
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          idempotencyKey: key,
          ...body,
        }),
      });
    const created = await post(
      `/api/projects/${projectId}/mcp/tool-calls`,
      {
        serverId: server.id,
        toolName: "publish_video",
        purpose: "Publish the lesson",
        inputs: { title: "a", channel: "b" },
        planId: null,
        dependentPlanItemIds: [],
      },
      "route-1",
    );
    expect(created.status).toBe(201);
    const call = ToolCallResponseV1Schema.parse(await created.json()).toolCall;
    const denied = await post(
      `/api/projects/${projectId}/mcp/tool-calls/${call.id}/decision`,
      { decision: "denied" },
      "route-2",
    );
    expect(ToolCallResponseV1Schema.parse(await denied.json()).toolCall.status).toBe("denied");
    const cancel = await post(
      `/api/projects/${projectId}/mcp/tool-calls/${call.id}/cancel`,
      {},
      "route-3",
    );
    expect(cancel.status).toBe(409);
  });
});

async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
