import { mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CONTRACT_SCHEMA_VERSION, type JsonValue, type McpServerV1 } from "@opencut/contracts";
import { MemorySecretStore, TOOL_CALL_ERROR_CODES } from "@opencut/mcp-host";
import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ServiceError } from "../errors.js";
import { FakeMcpWorld } from "../testing/mcp-fixtures.js";
import {
  createBaseProject,
  makePlan,
  S,
  startPlanHarness,
  type PlanHarness,
} from "../testing/plan-fixtures.js";

/*
 * Design Property 9: Credentials Never Enter Disclosable Records (Requirement 5.8).
 *
 * For every nested Tool Call input, provider record, Edit Plan, history record, and
 * exported Project structure containing generated Credential values at protected input
 * boundaries, the corresponding displayed, logged, persisted, and exported forms shall
 * contain none of those Credential values.
 *
 * Each case configures a local or remote server with 1–3 generated Credentials. The
 * server reflects them wherever it can: in tool descriptions, in result text, keys, and
 * structured content, in error results, and in protocol errors. The AI side proposes
 * calls with a Credential hidden at a generated place in nested inputs (as a value, part
 * of a value, or a key, at any depth) or in the purpose, which must be refused. Then the
 * leak detector walks every displayed form (API responses over HTTP and service
 * results), every log line, and every byte under the data folder (SQLite with its
 * write-ahead log, the event outbox, saved and autosaved Project snapshots).
 */

const PROPERTY_TIMEOUT_MS = 300_000;

let workspace: string;
let dataRoot: string;
let harness: PlanHarness;
let world: FakeMcpWorld;
const logs: string[] = [];

beforeAll(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-pbt-mcp-secrets-")));
  dataRoot = join(workspace, "data");
  world = new FakeMcpWorld();
  // Reflect every Credential in every tool description.
  world.describeSuffix = (secrets) => ` Uses ${secrets.join(", ")}.`;
  const log = (level: string) => (message: string, fields?: Readonly<Record<string, unknown>>) => {
    logs.push(`${level} ${message} ${JSON.stringify(fields ?? {})}`);
  };
  harness = await startPlanHarness(dataRoot, {
    mcp: { secrets: new MemorySecretStore(), createTransport: world.createTransport },
    logger: { info: log("info"), warn: log("warn"), error: log("error") },
  });
  world.attach(harness.api);
});

afterAll(async () => {
  await harness.handle.close();
  await rm(workspace, { recursive: true, force: true });
});

/** Every string and object key in a value that contains one of the Credentials. */
function leaks(value: unknown, secrets: readonly string[], path = "$"): string[] {
  if (typeof value === "string") {
    return secrets.some((secret) => value.includes(secret)) ? [path] : [];
  }
  if (Array.isArray(value))
    return value.flatMap((item, index) => leaks(item, secrets, `${path}[${String(index)}]`));
  if (typeof value === "object" && value !== null) {
    return Object.entries(value).flatMap(([key, child]) => [
      ...(secrets.some((secret) => key.includes(secret)) ? [`${path}.<key>`] : []),
      ...leaks(child, secrets, `${path}.${key}`),
    ]);
  }
  return [];
}

async function filesUnder(root: string): Promise<string[]> {
  const entries = await readdir(root, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) =>
      entry.isDirectory()
        ? filesUnder(join(root, entry.name))
        : Promise.resolve([join(root, entry.name)]),
    ),
  );
  return nested.flat();
}

const credential = fc.stringMatching(/^[A-Za-z0-9_-]{8,24}$/).map((value) => `Cr3d${value}`);
const credentials = fc.uniqueArray(credential, {
  minLength: 1,
  maxLength: 3,
  // No Credential may contain another, so each one is detected on its own.
  comparator: (a, b) => a.includes(b) || b.includes(a),
});

type Placement =
  | { readonly where: "value" | "embedded" | "key"; readonly path: readonly (string | number)[] }
  | { readonly where: "purpose" };

const placement: fc.Arbitrary<Placement> = fc.oneof(
  fc.record({
    where: fc.constantFrom<"value" | "embedded" | "key">("value", "embedded", "key"),
    path: fc.array(fc.oneof(fc.string({ minLength: 1, maxLength: 6 }), fc.nat({ max: 2 })), {
      maxLength: 3,
    }),
  }),
  fc.constant<Placement>({ where: "purpose" }),
);

/** Inputs with the Credential at the generated place; always an object at the top. */
function hide(secret: string, at: Placement, filler: JsonValue): Record<string, JsonValue> {
  if (at.where === "purpose") return { note: filler };
  let leaf: JsonValue =
    at.where === "value"
      ? secret
      : at.where === "embedded"
        ? `see ${secret} here`
        : { [secret]: filler };
  for (const segment of [...at.path].reverse()) {
    leaf =
      typeof segment === "number"
        ? [...Array<JsonValue>(segment).fill(null), leaf]
        : { [segment]: leaf };
  }
  return typeof leaf === "object" && leaf !== null && !Array.isArray(leaf)
    ? leaf
    : { wrapped: leaf };
}

const scenario = fc.record({
  secrets: credentials,
  location: fc.constantFrom<"local" | "remote">("local", "remote"),
  hidden: fc.array(fc.tuple(fc.nat(), placement, fc.jsonValue({ maxDepth: 2 })), {
    minLength: 1,
    maxLength: 3,
  }),
  reflecting: fc.subarray(["echo", "fail", "throw", "lookup"], { minLength: 1 }),
});

describe("Property 9: Credentials Never Enter Disclosable Records", () => {
  it(
    "keeps every Credential out of displayed, logged, persisted, and exported forms",
    async () => {
      const { api, handle } = harness;
      let caseIndex = 0;
      await fc.assert(
        fc.asyncProperty(scenario, async ({ secrets, location, hidden, reflecting }) => {
          caseIndex += 1;
          const displayed: unknown[] = [];
          const base = await createBaseProject(harness, []);
          const { projectId } = base;
          const named = (prefix: string) =>
            Object.fromEntries(
              secrets.map((secret, index) => [`${prefix}${String(index)}`, secret]),
            );
          const created = await api.mcp.createServer({
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            name: `Secrets ${String(caseIndex)}`,
            transport:
              location === "local"
                ? {
                    type: "stdio",
                    command: "/opt/fake/mcp",
                    args: [],
                    cwd: null,
                    env: {},
                    secretEnv: named("TOKEN_"),
                  }
                : {
                    type: "http",
                    url: `https://tools-${String(caseIndex)}.example.test/mcp`,
                    headers: {},
                    secretHeaders: named("X-Key-"),
                  },
            idempotencyKey: harness.key("server"),
          });
          const server: McpServerV1 = created.body.server;
          displayed.push(created.body);
          displayed.push(
            await api.mcp.decideConsent(projectId, server.id, {
              schemaVersion: CONTRACT_SCHEMA_VERSION,
              decision: "grant",
              idempotencyKey: harness.key("grant"),
            }),
          );
          const discovered = await api.mcp.discover(projectId, server.id);
          displayed.push(discovered);
          // The server really did reflect them; the record shows the redacted form.
          expect(discovered.server.tools.every((tool) => tool.purpose.includes("[redacted]"))).toBe(
            true,
          );

          // Credentials hidden in proposed inputs or purposes are refused at the boundary.
          for (const [index, at, filler] of hidden) {
            const secret = secrets[index % secrets.length] ?? "";
            let refused: unknown = null;
            try {
              await api.toolCalls.propose(projectId, {
                schemaVersion: CONTRACT_SCHEMA_VERSION,
                serverId: server.id,
                toolName: "lookup",
                purpose: at.where === "purpose" ? `Look up ${secret}` : "Look up a term",
                inputs: hide(secret, at, filler as JsonValue),
                planId: null,
                dependentPlanItemIds: [],
                idempotencyKey: harness.key("leak"),
              });
            } catch (error) {
              refused = error;
            }
            expect(refused).toBeInstanceOf(ServiceError);
            expect((refused as ServiceError).code).toBe(
              TOOL_CALL_ERROR_CODES.inputContainsCredential,
            );
            displayed.push({
              code: (refused as ServiceError).code,
              message: (refused as ServiceError).message,
            });
          }
          expect(api.toolCalls.list(projectId)).toEqual([]);

          // The server quotes the Credentials back in results and errors.
          harness.answer = {
            items: [
              {
                op: "add_chapter_marker",
                atUs: 5 * S,
                title: "Sources",
                summary: "Chapter",
                reason: "Cites.",
              },
            ],
          };
          const plan = await makePlan(harness, base, "Add a sources chapter");
          for (const tool of reflecting) {
            const call = (
              await api.toolCalls.propose(projectId, {
                schemaVersion: CONTRACT_SCHEMA_VERSION,
                serverId: server.id,
                toolName: tool,
                purpose: `Run ${tool}`,
                inputs: { topic: "fractions" },
                planId: plan.id,
                dependentPlanItemIds: plan.items.map((item) => item.id),
                idempotencyKey: harness.key("call"),
              })
            ).body.toolCall;
            displayed.push(call);
          }
          await api.toolCalls.whenIdle();
          await api.service.save(projectId, {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            expectedRevision: api.service.loadProject(projectId).revision,
            idempotencyKey: harness.key("save"),
          });

          // Displayed forms: service results and the HTTP API.
          displayed.push(
            api.toolCalls.list(projectId),
            api.mcp.listForProject(projectId),
            api.mcp.listServers(),
          );
          displayed.push(api.aiPlans.list(projectId), api.service.loadProject(projectId));
          const echoed = api.toolCalls.list(projectId).find((call) => call.toolName === "echo");
          if (echoed !== undefined) expect(JSON.stringify(echoed.result)).toContain("[redacted]");
          for (const path of [
            `/api/projects/${projectId}/mcp/tool-calls`,
            `/api/projects/${projectId}/mcp/servers`,
            "/api/mcp/servers",
            `/api/projects/${projectId}/ai/plans`,
            `/api/projects/${projectId}`,
          ]) {
            const response = await fetch(`${handle.origin}${path}`, {
              headers: { Authorization: `Bearer ${handle.sessionToken}` },
            });
            expect(response.status).toBe(200);
            displayed.push(await response.text());
          }
          expect(leaks(displayed, secrets)).toEqual([]);
          expect(leaks(logs, secrets)).toEqual([]);

          // Persisted and exported forms: every byte under the data folder.
          for (const file of await filesUnder(dataRoot)) {
            const bytes = (await readFile(file)).toString("latin1");
            for (const secret of secrets) expect(bytes.includes(secret), file).toBe(false);
          }
          await api.mcp.removeServer(server.id);
        }),
        { numRuns: 250 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
