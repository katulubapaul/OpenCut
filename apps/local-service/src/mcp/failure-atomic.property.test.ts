import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CONTRACT_SCHEMA_VERSION, type ToolCallStatus } from "@opencut/contracts";
import { MemorySecretStore, TOOL_CALL_ERROR_CODES } from "@opencut/mcp-host";
import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AI_SERVICE_ERROR_CODES } from "../ai/ai-plan-service.js";
import { ServiceError } from "../errors.js";
import { FakeMcpWorld, readyFakeServer } from "../testing/mcp-fixtures.js";
import {
  createBaseProject,
  decide,
  makePlan,
  S,
  startPlanHarness,
  type PlanHarness,
} from "../testing/plan-fixtures.js";

/*
 * Design Property 8: MCP Failure Is Atomic (Requirement 5.7).
 *
 * For every Tool Call with dependent Project changes and every generated timeout or
 * failure response, the Tool Call shall finish in a failure state and none of its
 * dependent Project changes shall commit.
 *
 * Each case makes an Edit Plan of 2–5 chapter markers, then proposes a Tool Call that
 * a generated, non-empty subset of the items depends on. The call then fails in a
 * generated way: a timeout, an error result, a protocol error, a malformed result, a
 * dropped connection, consent revoked or the server removed while it runs, the Creator
 * cancelling it, or the Creator denying it. Afterwards the call must be in a final
 * failure state with a fixed message, the Project must be unchanged, every dependent
 * item must be refused (also after consent is granted again), and the other items must
 * still apply, each as one Edit History entry.
 */

const PROPERTY_TIMEOUT_MS = 300_000;
const TIMEOUT_MS = 300;

let workspace: string;
let harness: PlanHarness;
let world: FakeMcpWorld;

beforeAll(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-pbt-mcp-atomic-")));
  world = new FakeMcpWorld();
  harness = await startPlanHarness(join(workspace, "data"), {
    mcp: {
      secrets: new MemorySecretStore(),
      createTransport: world.createTransport,
      toolCallTimeoutMs: TIMEOUT_MS,
    },
  });
  world.attach(harness.api);
});

afterAll(async () => {
  await harness.handle.close();
  await rm(workspace, { recursive: true, force: true });
});

type Mode =
  | "timeout"
  | "error_result"
  | "protocol_error"
  | "malformed"
  | "dropped"
  | "revoked"
  | "removed"
  | "cancelled"
  | "denied";

const OUTCOME: Readonly<
  Record<Mode, { tool: string; status: ToolCallStatus; code: string | null }>
> = {
  timeout: { tool: "hang", status: "failed", code: TOOL_CALL_ERROR_CODES.timeout },
  error_result: { tool: "fail", status: "failed", code: TOOL_CALL_ERROR_CODES.toolError },
  protocol_error: { tool: "throw", status: "failed", code: TOOL_CALL_ERROR_CODES.callFailed },
  malformed: { tool: "malformed", status: "failed", code: TOOL_CALL_ERROR_CODES.callFailed },
  dropped: { tool: "drop", status: "failed", code: "MCP_CONNECTION_CLOSED" },
  revoked: { tool: "hang", status: "failed", code: TOOL_CALL_ERROR_CODES.consentRevoked },
  removed: { tool: "hang", status: "failed", code: TOOL_CALL_ERROR_CODES.serverRemoved },
  cancelled: { tool: "hang", status: "cancelled", code: TOOL_CALL_ERROR_CODES.cancelled },
  denied: { tool: "publish_post", status: "denied", code: null },
};

function hasProtoKey(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false;
  if (Array.isArray(value)) return value.some(hasProtoKey);
  return Object.keys(value).some(
    (key) => key === "__proto__" || hasProtoKey((value as Record<string, unknown>)[key]),
  );
}

const scenario = fc.integer({ min: 2, max: 5 }).chain((count) =>
  fc.record({
    count: fc.constant(count),
    dependents: fc.subarray(
      Array.from({ length: count }, (_, index) => index),
      { minLength: 1 },
    ),
    mode: fc.constantFrom<Mode>(...(Object.keys(OUTCOME) as Mode[])),
    // OpenCut refuses inputs with a "__proto__" key at any depth (a separate rule with its
    // own tests), so they are not generated here: this property is about failed calls.
    inputs: fc
      .dictionary(fc.string({ minLength: 1, maxLength: 8 }), fc.jsonValue({ maxDepth: 2 }), {
        maxKeys: 3,
      })
      .filter((value) => !hasProtoKey(value)),
  }),
);

async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

describe("Property 8: MCP Failure Is Atomic", () => {
  it(
    "ends every failed call in a failure state and commits none of its dependent changes",
    async () => {
      const { api } = harness;
      let caseIndex = 0;
      await fc.assert(
        fc.asyncProperty(scenario, async ({ count, dependents, mode, inputs }) => {
          caseIndex += 1;
          const base = await createBaseProject(harness, []);
          const { projectId } = base;
          harness.answer = {
            items: Array.from({ length: count }, (_, index) => ({
              op: "add_chapter_marker",
              atUs: (index + 1) * 5 * S,
              title: `Part ${String(index + 1)}`,
              summary: `Chapter ${String(index + 1)}`,
              reason: "Starts a new topic.",
            })),
          };
          const plan = await makePlan(harness, base, "Add chapters");
          expect(plan.items).toHaveLength(count);
          const server = await readyFakeServer(api, projectId, `atomic-${String(caseIndex)}`);
          const dependentIds = dependents.map((index) => plan.items[index]?.id ?? "");
          const before = api.service.loadProject(projectId);

          const { tool, status, code } = OUTCOME[mode];
          const call = (
            await api.toolCalls.propose(projectId, {
              schemaVersion: CONTRACT_SCHEMA_VERSION,
              serverId: server.id,
              toolName: tool,
              purpose: `Prepare chapters with ${tool}`,
              inputs: inputs as Record<string, never>,
              planId: plan.id,
              dependentPlanItemIds: dependentIds,
              idempotencyKey: harness.key("call"),
            })
          ).body.toolCall;
          const current = () => api.toolCalls.get(projectId, call.id);

          if (mode === "denied") {
            expect(call.status).toBe("awaiting_approval");
            api.toolCalls.decide(projectId, call.id, {
              schemaVersion: CONTRACT_SCHEMA_VERSION,
              decision: "denied",
              idempotencyKey: harness.key("deny"),
            });
          } else {
            // Inputs that look like file content make even these tools sensitive.
            if (call.status === "awaiting_approval") {
              api.toolCalls.decide(projectId, call.id, {
                schemaVersion: CONTRACT_SCHEMA_VERSION,
                decision: "approved",
                idempotencyKey: harness.key("approve"),
              });
            }
          }
          if (mode === "revoked" || mode === "removed" || mode === "cancelled") {
            await until(() => current().status === "running");
            if (mode === "revoked") {
              await api.mcp.decideConsent(projectId, server.id, {
                schemaVersion: CONTRACT_SCHEMA_VERSION,
                decision: "revoke",
                idempotencyKey: harness.key("revoke"),
              });
            } else if (mode === "removed") {
              await api.mcp.removeServer(server.id);
            } else {
              api.toolCalls.cancel(projectId, call.id);
            }
          }
          await api.toolCalls.whenIdle();

          const finished = current();
          expect([finished.status, finished.failureCode]).toEqual([status, code]);
          expect(finished.result).toBeNull();
          if (code !== null) expect(finished.failureMessage).toMatch(/\S/);

          // Nothing committed, and every dependent change is refused.
          const attempt = (itemId: string) => {
            try {
              decide(harness, projectId, plan.id, [{ itemId, decision: "approved" }]);
            } catch (error) {
              return error;
            }
            return null;
          };
          const refuseAll = () => {
            for (const itemId of dependentIds) {
              const error = attempt(itemId);
              expect(error).toBeInstanceOf(ServiceError);
              expect((error as ServiceError).code).toBe(AI_SERVICE_ERROR_CODES.itemBlocked);
            }
            expect(api.service.loadProject(projectId)).toEqual(before);
          };
          expect(api.service.loadProject(projectId)).toEqual(before);
          refuseAll();
          if (mode === "revoked") {
            await api.mcp.decideConsent(projectId, server.id, {
              schemaVersion: CONTRACT_SCHEMA_VERSION,
              decision: "grant",
              idempotencyKey: harness.key("regrant"),
            });
            refuseAll();
          }
          const after = api.aiPlans.get(projectId, plan.id);
          for (const itemId of dependentIds) {
            expect(after.items.find((item) => item.id === itemId)?.decision).toBe("pending");
          }

          // Items that do not depend on the call still apply, one history entry each.
          let revision = before.revision;
          for (const item of plan.items) {
            if (dependentIds.includes(item.id)) continue;
            const result = decide(harness, projectId, plan.id, [
              { itemId: item.id, decision: "approved" },
            ]);
            expect(result.results[0]?.outcome).toBe("applied");
            revision += 1;
            expect(api.service.loadProject(projectId).revision).toBe(revision);
          }
          if (mode !== "removed") await api.mcp.removeServer(server.id);
        }),
        { numRuns: 250 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
