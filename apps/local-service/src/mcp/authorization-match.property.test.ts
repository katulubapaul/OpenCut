import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CONTRACT_SCHEMA_VERSION, type JsonValue, type McpServerV1 } from "@opencut/contracts";
import { findPrototypeKey, MemorySecretStore } from "@opencut/mcp-host";
import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ServiceError } from "../errors.js";
import { FakeMcpWorld, readyFakeServer } from "../testing/mcp-fixtures.js";
import { createBaseProject, startPlanHarness, type PlanHarness } from "../testing/plan-fixtures.js";

/*
 * Design Property 7: MCP Invocation Matches Authorization (Requirements 5.3–5.6).
 *
 * For every proposed Tool Call, denied calls shall cause zero transport invocations,
 * Sensitive Tool Calls shall cause zero transport invocations before approval, and
 * approved calls shall invoke exactly the approved server, tool name, and inputs once.
 *
 * Each case opens a new Project with two allowed in-memory servers and proposes 1–6
 * calls with generated tools, servers, and nested JSON inputs. Every sensitive call then
 * gets a generated decision: approve, deny, cancel, or none. The servers record each
 * request they receive. After proposing, the recorded calls must be exactly the
 * read-only ones; at the end, exactly the read-only ones plus the approved sensitive
 * ones, each once, with the same server, tool, and inputs. Deciding again sends nothing.
 */

const PROPERTY_TIMEOUT_MS = 240_000;
const TOOLS = ["lookup", "search", "publish_post", "update_record", "upload_file", "buy_credits"];

let workspace: string;
let harness: PlanHarness;
let world: FakeMcpWorld;
let servers: McpServerV1[];

beforeAll(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-pbt-mcp-auth-")));
  world = new FakeMcpWorld();
  harness = await startPlanHarness(join(workspace, "data"), {
    mcp: { secrets: new MemorySecretStore(), createTransport: world.createTransport },
  });
  world.attach(harness.api);
  const setup = await createBaseProject(harness, []);
  servers = [
    await readyFakeServer(harness.api, setup.projectId, "alpha"),
    await readyFakeServer(harness.api, setup.projectId, "beta"),
  ];
});

afterAll(async () => {
  await harness.handle.close();
  await rm(workspace, { recursive: true, force: true });
});

// The SDK's own server rejects argument keys named like Object.prototype members
// ("constructor", "toString"), so the in-memory server could not answer them; OpenCut
// still sends them unchanged and reports the server's refusal as a failure.
const key = fc
  .string({ minLength: 1, maxLength: 12 })
  .filter((name) => !(name in Object.prototype));
const inputs = fc.dictionary(key, fc.jsonValue({ maxDepth: 3 }), { maxKeys: 4 });
const proposal = fc.record({
  server: fc.integer({ min: 0, max: 1 }),
  tool: fc.constantFrom(...TOOLS),
  inputs,
  decision: fc.constantFrom("approve", "deny", "cancel", "none"),
});

/** A call as the server sees it, in a form that compares structurally. */
function signature(serverId: string, name: string, args: unknown): string {
  return JSON.stringify([serverId, name, args]);
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort();
}

describe("Property 7: MCP Invocation Matches Authorization", () => {
  it(
    "sends only read-only and approved calls, each exactly once with the approved inputs",
    async () => {
      const { api } = harness;
      await fc.assert(
        fc.asyncProperty(fc.array(proposal, { minLength: 1, maxLength: 6 }), async (cases) => {
          const { projectId } = await createBaseProject(harness, []);
          for (const server of servers) {
            await api.mcp.decideConsent(projectId, server.id, {
              schemaVersion: CONTRACT_SCHEMA_VERSION,
              decision: "grant",
              idempotencyKey: harness.key("grant"),
            });
          }
          const calls = [];
          for (const item of cases) {
            const server = servers[item.server];
            if (server === undefined) throw new Error("No server");
            const propose = () =>
              api.toolCalls.propose(projectId, {
                schemaVersion: CONTRACT_SCHEMA_VERSION,
                serverId: server.id,
                toolName: item.tool,
                purpose: `Use ${item.tool}`,
                inputs: item.inputs as Record<string, JsonValue>,
                planId: null,
                dependentPlanItemIds: [],
                idempotencyKey: harness.key("call"),
              });
            if (findPrototypeKey(item.inputs) !== null) {
              // Inputs that could not be stored and sent unchanged are refused, not altered.
              const refused = await propose().then(
                () => null,
                (error: unknown) => error,
              );
              expect(refused).toBeInstanceOf(ServiceError);
              expect((refused as ServiceError).status).toBe(422);
              continue;
            }
            const response = await propose();
            const record = response.body.toolCall;
            // The record holds what was proposed, unchanged.
            expect([record.serverId, record.toolName]).toEqual([server.id, item.tool]);
            // Compared as JSON, the form that is stored and sent (JSON has no -0).
            expect(JSON.stringify(record.redactedInputs)).toBe(JSON.stringify(item.inputs));
            calls.push({
              item,
              record,
              expected: signature(server.id, item.tool, record.redactedInputs),
            });
          }
          await api.toolCalls.whenIdle();

          const readOnly = calls.filter((call) => call.record.risk === "read_only");
          const sensitive = calls.filter((call) => call.record.risk !== "read_only");
          // Tools whose names imply a sensitive action are never read-only.
          for (const call of calls) {
            if (!["lookup", "search"].includes(call.item.tool)) {
              expect(call.record.risk).not.toBe("read_only");
            }
          }
          const received = () =>
            sorted(
              world
                .calls({ projectId })
                .map((invocation) =>
                  signature(invocation.serverId, invocation.name, invocation.args),
                ),
            );
          // Before any decision: exactly the read-only calls, and nothing sensitive.
          expect(received()).toEqual(sorted(readOnly.map((call) => call.expected)));
          for (const call of sensitive) {
            expect(api.toolCalls.get(projectId, call.record.id).status).toBe("awaiting_approval");
          }

          const approved = [];
          for (const call of sensitive) {
            const decide = (decision: "approved" | "denied") =>
              api.toolCalls.decide(projectId, call.record.id, {
                schemaVersion: CONTRACT_SCHEMA_VERSION,
                decision,
                idempotencyKey: harness.key("decision"),
              });
            if (call.item.decision === "approve") {
              decide("approved");
              approved.push(call);
            } else if (call.item.decision === "deny") {
              decide("denied");
            } else if (call.item.decision === "cancel") {
              api.toolCalls.cancel(projectId, call.record.id);
            }
            await api.toolCalls.whenIdle();
            // A second decision is refused and sends nothing.
            if (call.item.decision !== "none") {
              let refused: unknown;
              try {
                decide("approved");
              } catch (error) {
                refused = error;
              }
              expect(refused).toBeInstanceOf(ServiceError);
              expect((refused as ServiceError).status).toBe(409);
            }
          }
          await api.toolCalls.whenIdle();

          expect(received()).toEqual(
            sorted([...readOnly, ...approved].map((call) => call.expected)),
          );
          const expectedStatus = {
            approve: "succeeded",
            deny: "denied",
            cancel: "cancelled",
            none: "awaiting_approval",
          } as const;
          for (const call of sensitive) {
            expect(api.toolCalls.get(projectId, call.record.id).status).toBe(
              expectedStatus[call.item.decision],
            );
          }
          for (const call of readOnly) {
            expect(api.toolCalls.get(projectId, call.record.id).status).toBe("succeeded");
          }
        }),
        { numRuns: 250 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
