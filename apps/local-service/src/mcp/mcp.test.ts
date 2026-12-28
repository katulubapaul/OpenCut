/*
 * The MCP Server Registry through the local service (Requirements 5.1, 5.2, 5.8): write-
 * only Credentials, off-by-default per-Project consent, discovery only with consent,
 * revocation closing the connection, and removal deleting Credentials.
 */
import { readdir, readFile, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONTRACT_SCHEMA_VERSION,
  McpProjectServerListResponseV1Schema,
  McpProjectServerResponseV1Schema,
  McpServerListResponseV1Schema,
  McpServerResponseV1Schema,
  type McpServerV1,
} from "@opencut/contracts";
import { MCP_CONNECTION_ERROR_CODES, MemorySecretStore } from "@opencut/mcp-host";
import { FakeClock } from "@opencut/test-fixtures/clock";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ProjectSnapshotResponseSchema } from "../../../editor-web/src/api/responses.js";
import { startProjectService, type ProjectApi } from "../projects/project-api.js";
import type { LocalServiceHandle } from "../server.js";
import { MCP_SERVICE_ERROR_CODES } from "./mcp-service.js";

const FIXTURE = fileURLToPath(
  new URL("../../../../packages/mcp-host/test-fixtures/stdio-server.mjs", import.meta.url),
);
const TOKEN = "tok-expected-123";

let workspace: string;
let service: { handle: LocalServiceHandle; api: ProjectApi } | undefined;
let secrets: MemorySecretStore;
let keys = 0;

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-mcp-")));
  secrets = new MemorySecretStore();
  service = await startProjectService(
    { dataRoot: join(workspace, "data") },
    { autosave: { timers: new FakeClock(Date.now()) }, mcp: { secrets, connectTimeoutMs: 5_000 } },
  );
});

afterEach(async () => {
  await service?.handle.close();
  service = undefined;
  await rm(workspace, { recursive: true, force: true });
});

async function call(
  method: "GET" | "POST" | "DELETE",
  path: string,
  body?: Record<string, unknown>,
  keyInBody = true,
) {
  if (service === undefined) throw new Error("Not started");
  keys += 1;
  const key = (body?.["idempotencyKey"] as string | undefined) ?? `key-${String(keys)}`;
  const response = await fetch(`${service.handle.origin}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${service.handle.sessionToken}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json", "Idempotency-Key": key }),
    },
    ...(body === undefined
      ? {}
      : {
          body: JSON.stringify({
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            ...(keyInBody ? { idempotencyKey: key } : {}),
            ...body,
          }),
        }),
  });
  const text = await response.text();
  return {
    status: response.status,
    text,
    json: (text === "" ? null : JSON.parse(text)) as
      ({ error?: { code: string; message: string } } & Record<string, unknown>) | null,
  };
}

async function project(name: string): Promise<string> {
  const created = await call(
    "POST",
    "/api/projects",
    { name, autosaveInactivityMs: 600_000 },
    false,
  );
  return ProjectSnapshotResponseSchema.parse(created.json).snapshot.projectId;
}

async function addServer(token = TOKEN, idempotencyKey?: string): Promise<McpServerV1> {
  const response = await call("POST", "/api/mcp/servers", {
    name: "Math lookups",
    transport: {
      type: "stdio",
      command: process.execPath,
      args: [FIXTURE, "require-token"],
      cwd: null,
      env: { LESSON: "fractions" },
      secretEnv: { API_TOKEN: token },
    },
    ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
  });
  expect([201, 200]).toContain(response.status);
  return McpServerResponseV1Schema.parse(response.json).server;
}

async function databaseBytes(): Promise<string> {
  const root = join(workspace, "data");
  const names = (await readdir(root)).filter((name) => name.startsWith("opencut.sqlite"));
  const contents = await Promise.all(names.map((name) => readFile(join(root, name))));
  return Buffer.concat(contents).toString("latin1");
}

const consent = (projectId: string, serverId: string, decision: "grant" | "revoke") =>
  call("POST", `/api/projects/${projectId}/mcp/servers/${serverId}/consent`, { decision });
const discover = (projectId: string, serverId: string) =>
  call("POST", `/api/projects/${projectId}/mcp/servers/${serverId}/discover`, {});

describe("MCP Server Registry", () => {
  it("stores Credentials only in the secret store and never returns them", async () => {
    const server = await addServer();
    expect(server).toMatchObject({
      name: "Math lookups",
      destination: "This computer (node)",
      location: "local",
      tools: [],
      lastError: null,
    });
    expect(server.transport.type === "stdio" && server.transport.secretEnv["API_TOKEN"]).toMatch(
      /^secret:mcp-[0-9a-f]{32}$/,
    );
    expect(server.transport.type === "stdio" && server.transport.env).toEqual({
      LESSON: "fractions",
    });
    expect(secrets.size).toBe(1);

    const listed = await call("GET", "/api/mcp/servers");
    expect(McpServerListResponseV1Schema.parse(listed.json).servers.map((item) => item.id)).toEqual(
      [server.id],
    );
    expect(listed.text).not.toContain(TOKEN);
    expect(await databaseBytes()).not.toContain(TOKEN);

    // A retry with the same key returns the same server without storing another Credential.
    const replay = await addServer(TOKEN, "same-key");
    expect((await addServer(TOKEN, "same-key")).id).toBe(replay.id);
    expect(secrets.size).toBe(2);
  });

  it("refuses unsafe configurations without storing anything", async () => {
    const response = await call("POST", "/api/mcp/servers", {
      name: "Remote",
      transport: {
        type: "http",
        url: "http://tools.example.test/mcp",
        headers: {},
        secretHeaders: { Authorization: "Bearer abcdef" },
      },
    });
    expect(response.status).toBe(422);
    expect(response.json?.error).toEqual({
      code: MCP_SERVICE_ERROR_CODES.invalidConfig,
      message:
        "Remote MCP servers must use https. Plain http is allowed only for servers on this computer.",
      details: null,
      currentRevision: null,
    });
    expect(response.text).not.toContain("abcdef");
    expect(secrets.size).toBe(0);
    expect(
      McpServerListResponseV1Schema.parse((await call("GET", "/api/mcp/servers")).json).servers,
    ).toEqual([]);
  });

  it("keeps a server off in every Project until the Creator allows it there", async () => {
    const server = await addServer();
    const lesson = await project("Lesson");
    const other = await project("Other");

    const listed = McpProjectServerListResponseV1Schema.parse(
      (await call("GET", `/api/projects/${lesson}/mcp/servers`)).json,
    ).servers;
    expect(listed.map((item) => [item.server.id, item.consent, item.connection])).toEqual([
      [server.id, "not_granted", "disconnected"],
    ]);
    const refused = await discover(lesson, server.id);
    expect([refused.status, refused.json?.error?.code]).toEqual([
      403,
      MCP_SERVICE_ERROR_CODES.consentRequired,
    ]);

    const granted = McpProjectServerResponseV1Schema.parse(
      (await consent(lesson, server.id, "grant")).json,
    ).server;
    expect(granted.consent).toBe("granted");
    const discovered = McpProjectServerResponseV1Schema.parse(
      (await discover(lesson, server.id)).json,
    ).server;
    expect(discovered.connection).toBe("connected");
    // The first three fixture tools; the rest are for Tool Call tests.
    expect(discovered.server.tools.slice(0, 3).map((tool) => [tool.name, tool.purpose])).toEqual([
      ["lookup_definition", "Looks up the definition of a math term."],
      ["env_names", "Lists the names of environment variables the server received."],
      ["unsafe_description", expect.stringMatching(/^Posts to the web x+$/) as string],
    ]);
    expect(discovered.server.toolsDiscoveredAt).not.toBeNull();

    // Consent in one Project does not carry over.
    const otherView = McpProjectServerListResponseV1Schema.parse(
      (await call("GET", `/api/projects/${other}/mcp/servers`)).json,
    ).servers[0];
    expect([otherView?.consent, otherView?.connection]).toEqual(["not_granted", "disconnected"]);
    expect((await discover(other, server.id)).status).toBe(403);

    // Revoking closes this Project's connection and blocks discovery again.
    const revoked = McpProjectServerResponseV1Schema.parse(
      (await consent(lesson, server.id, "revoke")).json,
    ).server;
    expect([revoked.consent, revoked.connection]).toEqual(["revoked", "disconnected"]);
    expect(service?.api.mcp.connections.status({ projectId: lesson, serverId: server.id })).toBe(
      "disconnected",
    );
    expect((await discover(lesson, server.id)).json?.error?.code).toBe(
      MCP_SERVICE_ERROR_CODES.consentRequired,
    );
  });

  it("reports connection failures plainly and records them on the server", async () => {
    const server = await addServer("wrong-token-value");
    const lesson = await project("Lesson");
    await consent(lesson, server.id, "grant");
    const failed = await discover(lesson, server.id);
    expect(failed.status).toBe(502);
    expect(failed.json?.error).toMatchObject({
      code: MCP_CONNECTION_ERROR_CODES.connectFailed,
      message: "OpenCut could not connect to the server.",
    });
    expect(failed.text).not.toContain("wrong-token-value");
    const view = McpProjectServerListResponseV1Schema.parse(
      (await call("GET", `/api/projects/${lesson}/mcp/servers`)).json,
    ).servers[0];
    expect(view?.server.lastError).toEqual({
      code: MCP_CONNECTION_ERROR_CODES.connectFailed,
      message: "OpenCut could not connect to the server.",
    });
    expect(view?.connection).toBe("failed");
  });

  it("removes a server, its consents, its connections, and its Credentials", async () => {
    const server = await addServer();
    const lesson = await project("Lesson");
    await consent(lesson, server.id, "grant");
    await discover(lesson, server.id);
    expect(secrets.size).toBe(1);

    const removed = await call("DELETE", `/api/mcp/servers/${server.id}`);
    expect(removed.status).toBe(204);
    expect(secrets.size).toBe(0);
    expect(service?.api.mcp.connections.status({ projectId: lesson, serverId: server.id })).toBe(
      "disconnected",
    );
    expect(
      McpProjectServerListResponseV1Schema.parse(
        (await call("GET", `/api/projects/${lesson}/mcp/servers`)).json,
      ).servers,
    ).toEqual([]);
    expect((await call("DELETE", `/api/mcp/servers/${server.id}`)).json?.error?.code).toBe(
      MCP_SERVICE_ERROR_CODES.serverNotFound,
    );
  });
});
