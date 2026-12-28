import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  CONTRACT_SCHEMA_VERSION,
  type AiDisclosureV1,
  type McpServerV1,
  type ToolCallRecordV1,
} from "@opencut/contracts";
import { FakePlanningProvider } from "@opencut/ai-orchestrator";
import { MemorySecretStore } from "@opencut/mcp-host";
import { FakeClock } from "@opencut/test-fixtures/clock";
import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ServiceError } from "../errors.js";
import { startProjectService, type ProjectApi } from "../projects/project-api.js";
import type { LocalServiceHandle } from "../server.js";
import { FakeMcpWorld, readyFakeServer } from "../testing/mcp-fixtures.js";

/*
 * Design Property 11: External Transfer Requires Current Authorization (Requirements
 * 10.1, 10.3).
 *
 * For every generated sequence of Creator actions, AI requests, MCP consent changes, and
 * Tool Calls, content transfer shall occur only after a Creator-initiated operation and
 * required first-transfer disclosure, and no Tool Call shall begin after its MCP Server
 * consent is revoked.
 *
 * Each case runs 1–25 generated actions on a new Project with a local and a remote MCP
 * Server (both off at first) and a remote AI provider: granting and revoking consent,
 * discovery, read-only and sensitive Tool Call proposals (some still running when the
 * next action starts), approvals, denials, AI disclosures, and plan requests with and
 * without a valid, unused disclosure. The transports record every request when OpenCut
 * sends it, with the Project's consent at that moment. A model of consent and
 * disclosures predicts which actions must be refused.
 *
 * Checked after every action and at the end:
 * - every MCP request (tools/list and tools/call) was sent while the server was allowed;
 * - every tools/call matches a read-only proposal or an approved one, at most once each;
 * - the first transfer to the remote server is recorded only after consent;
 * - the AI provider received exactly one request per accepted plan request, each with a
 *   disclosure made before it and never reused; disclosures alone send nothing.
 */

const PROPERTY_TIMEOUT_MS = 300_000;

let workspace: string;
let handle: LocalServiceHandle;
let api: ProjectApi;
let world: FakeMcpWorld;
let provider: FakePlanningProvider;
/** A local and a remote server, with tools listed once in a setup Project. */
let sharedServers: McpServerV1[];
let keys = 0;
const key = (prefix: string) => {
  keys += 1;
  return `${prefix}-${String(keys)}`;
};

beforeAll(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-pbt-authorization-")));
  world = new FakeMcpWorld();
  provider = new FakePlanningProvider({
    id: "remote-planner",
    location: "remote",
    respond: () => ({ items: [] }),
  });
  ({ handle, api } = await startProjectService(
    { dataRoot: join(workspace, "data") },
    {
      autosave: { timers: new FakeClock(Date.now()) },
      ai: { providers: [provider] },
      mcp: {
        secrets: new MemorySecretStore(),
        createTransport: world.createTransport,
        toolCallTimeoutMs: 2_000,
      },
    },
  ));
  world.attach(api);
  const setup = (
    await api.service.createProject(
      { schemaVersion: CONTRACT_SCHEMA_VERSION, name: "Setup", autosaveInactivityMs: 600_000 },
      "setup",
    )
  ).body.snapshot.projectId;
  sharedServers = [
    await readyFakeServer(api, setup, "local"),
    await readyFakeServer(api, setup, "remote", { location: "remote" }),
  ];
});

afterAll(async () => {
  await handle.close();
  await rm(workspace, { recursive: true, force: true });
});

type Action =
  | { readonly type: "grant" | "revoke" | "discover"; readonly server: number }
  | { readonly type: "read" | "sensitive"; readonly server: number; readonly settle: boolean }
  | { readonly type: "approve" | "deny"; readonly server: number }
  | { readonly type: "idle" }
  | { readonly type: "disclose" }
  | { readonly type: "plan"; readonly disclosure: "fresh" | "reused" | "missing" };

const server = fc.integer({ min: 0, max: 1 });
const action: fc.Arbitrary<Action> = fc.oneof(
  { weight: 3, arbitrary: fc.record({ type: fc.constant("grant" as const), server }) },
  {
    weight: 2,
    arbitrary: fc.record({ type: fc.constantFrom("revoke" as const, "discover" as const), server }),
  },
  {
    weight: 5,
    arbitrary: fc.record({
      type: fc.constantFrom("read" as const, "sensitive" as const),
      server,
      settle: fc.boolean(),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({ type: fc.constantFrom("approve" as const, "deny" as const), server }),
  },
  { weight: 1, arbitrary: fc.constant({ type: "idle" as const }) },
  { weight: 1, arbitrary: fc.constant({ type: "disclose" as const }) },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant("plan" as const),
      disclosure: fc.constantFrom("fresh" as const, "reused" as const, "missing" as const),
    }),
  },
);

async function refusal(work: () => unknown): Promise<ServiceError | null> {
  try {
    await work();
    return null;
  } catch (error) {
    if (error instanceof ServiceError) return error;
    throw error;
  }
}

function signature(serverId: string, name: string, args: unknown): string {
  return JSON.stringify([serverId, name, args]);
}

describe("Property 11: External Transfer Requires Current Authorization", () => {
  it(
    "transfers only after Creator-initiated, disclosed, currently allowed operations",
    async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(action, { minLength: 1, maxLength: 25, size: "max" }),
          async (actions) => {
            const snapshot = (
              await api.service.createProject(
                {
                  schemaVersion: CONTRACT_SCHEMA_VERSION,
                  name: "Authorization",
                  autosaveInactivityMs: 600_000,
                },
                key("create"),
              )
            ).body.snapshot;
            const { projectId } = snapshot;
            // Both servers start off in the new Project.
            const servers: McpServerV1[] = [...sharedServers];
            const granted = [false, false];
            const everGranted = [false, false];
            const proposals: ToolCallRecordV1[] = [];
            const approvedIds = new Set<string>();
            const disclosures: AiDisclosureV1[] = [];
            const used = new Set<string>();
            const providerBefore = provider.requests.length;
            let acceptedPlans = 0;
            let serial = 0;

            const consent = (index: number, decision: "grant" | "revoke") =>
              api.mcp.decideConsent(projectId, servers[index]?.id ?? "", {
                schemaVersion: CONTRACT_SCHEMA_VERSION,
                decision,
                idempotencyKey: key("consent"),
              });
            const pending = (index: number) =>
              api.toolCalls
                .list(projectId)
                .filter(
                  (call) =>
                    call.serverId === servers[index]?.id && call.status === "awaiting_approval",
                )
                .at(-1);

            const checkInvariants = () => {
              const sent = world.invocations.filter((item) => item.projectId === projectId);
              // No request is sent while the server is not allowed.
              expect(sent.filter((item) => !item.granted)).toEqual([]);
              // Every call matches a read-only or approved proposal, at most once each.
              const allowed = proposals
                .filter((call) => call.risk === "read_only" || approvedIds.has(call.id))
                .map((call) => signature(call.serverId, call.toolName, call.redactedInputs));
              const remaining = [...allowed];
              for (const item of sent.filter((entry) => entry.kind === "call")) {
                const index = remaining.indexOf(signature(item.serverId, item.name, item.args));
                expect(index).toBeGreaterThanOrEqual(0);
                remaining.splice(index, 1);
              }
              // The AI provider got exactly the accepted plan requests.
              expect(provider.requests.length - providerBefore).toBe(acceptedPlans);
            };

            for (const step of actions) {
              serial += 1;
              const index = "server" in step ? step.server : 0;
              const target = servers[index];
              if (target === undefined) throw new Error("No server");
              switch (step.type) {
                case "grant":
                case "revoke":
                  await consent(index, step.type);
                  granted[index] = step.type === "grant";
                  if (step.type === "grant") everGranted[index] = true;
                  if (step.type === "revoke") {
                    // Revocation fails every open call of that server at once.
                    for (const call of api.toolCalls.list(projectId)) {
                      if (call.serverId === target.id) {
                        expect(["awaiting_approval", "approved", "running"]).not.toContain(
                          call.status,
                        );
                      }
                    }
                  }
                  break;
                case "discover": {
                  const error = await refusal(() => api.mcp.discover(projectId, target.id));
                  expect(error?.status ?? 200).toBe(granted[index] === true ? 200 : 403);
                  break;
                }
                case "read":
                case "sensitive": {
                  const tool = step.type === "read" ? "slow" : "publish_post";
                  const inputs =
                    step.type === "read"
                      ? { ms: 3, step: serial }
                      : { title: `Lesson ${String(serial)}` };
                  const error = await refusal(async () => {
                    const response = await api.toolCalls.propose(projectId, {
                      schemaVersion: CONTRACT_SCHEMA_VERSION,
                      serverId: target.id,
                      toolName: tool,
                      purpose: `Step ${String(serial)}`,
                      inputs,
                      planId: null,
                      dependentPlanItemIds: [],
                      idempotencyKey: key("call"),
                    });
                    proposals.push(response.body.toolCall);
                  });
                  // Tools are known only after a discovery; consent is required either way.
                  const expected =
                    granted[index] !== true
                      ? 403
                      : (servers[index]?.tools.length ?? 0) > 0
                        ? null
                        : 422;
                  expect(error?.status ?? null).toBe(expected);
                  if (step.settle) await api.toolCalls.whenIdle();
                  break;
                }
                case "approve":
                case "deny": {
                  const call = pending(index);
                  if (call === undefined) break;
                  expect(granted[index]).toBe(true);
                  api.toolCalls.decide(projectId, call.id, {
                    schemaVersion: CONTRACT_SCHEMA_VERSION,
                    decision: step.type === "approve" ? "approved" : "denied",
                    idempotencyKey: key("decision"),
                  });
                  if (step.type === "approve") approvedIds.add(call.id);
                  break;
                }
                case "idle":
                  await api.toolCalls.whenIdle();
                  break;
                case "disclose": {
                  const before = provider.requests.length;
                  const { disclosure } = api.aiPlans.createDisclosure(projectId, {
                    schemaVersion: CONTRACT_SCHEMA_VERSION,
                    providerId: provider.info.id,
                    selectedRanges: [],
                    idempotencyKey: key("disclose"),
                  }).body;
                  expect(provider.requests.length).toBe(before);
                  disclosures.push(disclosure);
                  break;
                }
                case "plan": {
                  const fresh = disclosures.find((item) => !used.has(item.id));
                  const reused = disclosures.find((item) => used.has(item.id));
                  const disclosureId =
                    step.disclosure === "fresh"
                      ? fresh?.id
                      : step.disclosure === "reused"
                        ? reused?.id
                        : "disclosure-that-does-not-exist";
                  if (disclosureId === undefined) break;
                  const error = await refusal(() =>
                    api.aiPlans.createPlan(projectId, {
                      schemaVersion: CONTRACT_SCHEMA_VERSION,
                      request: `Plan ${String(serial)}`,
                      expectedRevision: api.service.loadProject(projectId).revision,
                      selectedRanges: [],
                      disclosureRecordId: disclosureId,
                      idempotencyKey: key("plan"),
                    }),
                  );
                  if (step.disclosure === "fresh") {
                    expect(error).toBeNull();
                    used.add(disclosureId);
                    acceptedPlans += 1;
                  } else {
                    expect(error).not.toBeNull();
                  }
                  await api.aiPlans.whenIdle();
                  break;
                }
              }
              // Refresh what the service knows about tools after a discovery.
              servers[index] = api.mcp.getServer(target.id);
              checkInvariants();
            }
            await api.toolCalls.whenIdle();
            checkInvariants();

            // Sending to the remote server records its first transfer; without consent ever
            // given, there is none.
            const remote = servers[1];
            const sentRemote = world.calls({ projectId, serverId: remote?.id ?? "" }).length;
            const database = new DatabaseSync(join(workspace, "data", "opencut.sqlite"), {
              readOnly: true,
            });
            const row = database
              .prepare(
                `SELECT first_transfer_at FROM external_transfers
               WHERE project_id = ? AND destination_kind = 'mcp_server' AND destination_id = ?`,
              )
              .get(projectId, remote?.id ?? "");
            database.close();
            if (sentRemote > 0) expect(row).toBeDefined();
            if (everGranted[1] !== true) expect(row).toBeUndefined();
          },
        ),
        { numRuns: 250 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
