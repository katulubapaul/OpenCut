import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { McpStdioTransportV1, McpTransportV1 } from "@opencut/contracts";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { describeDestination, McpConfigError, validateTransport } from "./config.js";
import {
  MCP_CONNECTION_ERROR_CODES,
  McpConnectionError,
  McpConnectionManager,
} from "./connections.js";
import { MAX_PURPOSE_LENGTH, sanitizeTools } from "./discovery.js";
import { REDACTED, redactText, redactValue } from "./redaction.js";
import { MemorySecretStore, newSecretRef } from "./secrets.js";

const FIXTURE = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "test-fixtures",
  "stdio-server.mjs",
);
const TOKEN = "tok-expected-123";

function stdio(
  mode: string,
  secretEnv: Record<string, string> = {},
  env: Record<string, string> = {},
): McpStdioTransportV1 {
  return {
    type: "stdio",
    command: process.execPath,
    args: [FIXTURE, mode],
    cwd: null,
    env,
    secretEnv,
  };
}

async function failureCode(work: Promise<unknown>): Promise<string> {
  try {
    await work;
  } catch (error) {
    if (error instanceof McpConnectionError) return error.code;
    throw error;
  }
  throw new Error("Expected a failure");
}

describe("server configuration", () => {
  const http = (
    url: string,
    extra: Partial<Extract<McpTransportV1, { type: "http" }>> = {},
  ): McpTransportV1 => ({ type: "http", url, headers: {}, secretHeaders: {}, ...extra });

  it("accepts absolute programs and https or local http addresses", () => {
    expect(() => validateTransport(stdio("normal"))).not.toThrow();
    expect(() => validateTransport(http("https://tools.example.test/mcp"))).not.toThrow();
    for (const local of [
      "http://127.0.0.1:9000/mcp",
      "http://localhost:9000/mcp",
      "http://[::1]:9000/mcp",
    ]) {
      expect(() => validateTransport(http(local))).not.toThrow();
    }
  });

  it("refuses unsafe configurations with a plain reason", () => {
    const refused: [McpTransportV1, RegExp, string[]?][] = [
      [{ ...stdio("normal"), command: "node" }, /full path/],
      [{ ...stdio("normal"), cwd: "relative/dir" }, /full path/],
      [stdio("normal", {}, { LD_PRELOAD: "/tmp/x.so" }), /LD_PRELOAD is not allowed/],
      [stdio("normal", { NODE_OPTIONS: "secret:x" }), /NODE_OPTIONS is not allowed/],
      [stdio("normal", { TOKEN: "secret:x" }, { TOKEN: "plain" }), /set twice/],
      [http("http://tools.example.test/mcp"), /must use https/],
      [http("https://user:pass@tools.example.test/mcp"), /user name or password/],
      [http("https://tools.example.test/mcp#frag"), /fragment/],
      [
        http("https://tools.example.test/mcp", { headers: { Host: "evil" } }),
        /host is set by OpenCut/,
      ],
      [
        http("https://tools.example.test/mcp", {
          headers: { "X-Key": "a" },
          secretHeaders: { "x-key": "secret:x" },
        }),
        /set twice/,
      ],
      [stdio("normal"), /at least 4 characters/, ["abc"]],
    ];
    for (const [transport, message, secrets] of refused) {
      expect(() => validateTransport(transport, secrets ?? [])).toThrow(McpConfigError);
      expect(() => validateTransport(transport, secrets ?? [])).toThrow(message);
    }
  });

  it("names the destination", () => {
    expect(describeDestination(stdio("normal"))).toEqual({
      destination: `This computer (${process.execPath.split("/").at(-1) ?? ""})`,
      location: "local",
    });
    expect(describeDestination(http("https://tools.example.test/mcp"))).toEqual({
      destination: "tools.example.test",
      location: "remote",
    });
    expect(describeDestination(http("http://127.0.0.1:9000/mcp"))).toEqual({
      destination: "This computer (127.0.0.1:9000)",
      location: "local",
    });
  });
});

describe("redaction", () => {
  it("removes Credential values from text, nested values, and keys", () => {
    const secrets = ["sk-live-ABCD", "abc", "sk-live-ABCD-longer"];
    expect(redactText("auth sk-live-ABCD-longer and sk-live-ABCD; abc stays", secrets)).toBe(
      `auth ${REDACTED} and ${REDACTED}; abc stays`,
    );
    const cyclic: Record<string, unknown> = {
      nested: [{ token: "Bearer sk-live-ABCD" }],
      "sk-live-ABCD": 1,
    };
    cyclic["self"] = cyclic;
    expect(redactValue(cyclic, secrets)).toEqual({
      nested: [{ token: `Bearer ${REDACTED}` }],
      [REDACTED]: 1,
      self: REDACTED,
    });
  });
});

describe("tool discovery", () => {
  it("keeps safe tools, cleans purposes, and skips unusable ones", () => {
    const result = sanitizeTools("server-1", [
      {
        name: "lookup",
        description: "Finds \u202edefinitions\u0007\n of   terms",
        inputSchema: { type: "object" },
        annotations: { readOnlyHint: true, destructiveHint: "yes" },
      },
      { name: "lookup", description: "Duplicate" },
      { name: "rm -rf /", description: "Bad name" },
      { name: "untitled", title: "Untitled tool" },
      { name: "silent" },
      { name: "huge", inputSchema: { blob: "x".repeat(40_000) } },
      { name: "long", description: "y".repeat(2_000) },
    ]);
    expect(result.tools.map((tool) => [tool.name, tool.purpose.slice(0, 40)])).toEqual([
      ["lookup", "Finds definitions of terms"],
      ["untitled", "Untitled tool"],
      ["silent", "The server did not describe this tool."],
      ["long", "y".repeat(40)],
    ]);
    expect(result.tools[0]?.hints).toEqual({
      readOnly: true,
      destructive: null,
      idempotent: null,
      openWorld: null,
    });
    expect(result.tools[3]?.purpose).toHaveLength(MAX_PURPOSE_LENGTH);
    expect(result.skipped.map((item) => item.name)).toEqual(["lookup", "rm -rf /", "huge"]);
  });
});

describe("stdio connections", () => {
  const key = { projectId: "project-1", serverId: "server-1" };
  let manager: McpConnectionManager | undefined;
  afterEach(async () => {
    await manager?.closeAll();
    manager = undefined;
    delete process.env["OPENCUT_CANARY"];
    vi.restoreAllMocks();
  });

  it("starts the program with only safe and configured variables and discovers its tools", async () => {
    process.env["OPENCUT_CANARY"] = "must-not-leak";
    const secrets = new MemorySecretStore();
    const ref = newSecretRef();
    await secrets.set(ref, TOKEN);
    const statuses: string[] = [];
    manager = new McpConnectionManager({
      secrets,
      onStatusChange: (_key, status) => statuses.push(status),
    });
    const stderr = vi.spyOn(process.stderr, "write");
    const server = {
      id: "server-1",
      transport: stdio("require-token", { API_TOKEN: ref }, { LESSON: "fractions" }),
    };

    const result = await manager.discover(key, server);
    expect(result.tools.map((tool) => tool.name)).toEqual([
      "lookup_definition",
      "env_names",
      "unsafe_description",
      "publish_video",
      "wait",
      "fail",
      "echo_token",
    ]);
    expect(result.tools[0]).toMatchObject({
      purpose: "Looks up the definition of a math term.",
      hints: { readOnly: true, openWorld: false },
    });
    expect(result.tools[2]?.purpose.startsWith("Posts to the web x")).toBe(true);
    expect(result.tools[2]?.hints.destructive).toBe(true);
    expect(manager.status(key)).toBe("connected");
    expect(statuses).toEqual(["connecting", "connected"]);

    const names = await manager.client(key)?.callTool({ name: "env_names", arguments: {} });
    const received = JSON.parse(
      (names?.content as { text: string }[])[0]?.text ?? "[]",
    ) as string[];
    expect(received).toContain("API_TOKEN");
    expect(received).toContain("LESSON");
    expect(received).not.toContain("OPENCUT_CANARY");
    // The server printed the token to stderr; none of it reached OpenCut's output.
    expect(stderr.mock.calls.some(([chunk]) => String(chunk).includes(TOKEN))).toBe(false);

    await manager.disconnect(key);
    expect(manager.status(key)).toBe("disconnected");
    expect(manager.client(key)).toBeUndefined();
  });

  it("keeps connections of different Projects apart", async () => {
    manager = new McpConnectionManager({ secrets: new MemorySecretStore() });
    const server = { id: "server-1", transport: stdio("normal") };
    const other = { projectId: "project-2", serverId: "server-1" };
    await manager.discover(key, server);
    await manager.discover(other, server);
    await manager.disconnect(key);
    expect([manager.status(key), manager.status(other)]).toEqual(["disconnected", "connected"]);
    await manager.disconnectServer("server-1");
    expect(manager.status(other)).toBe("disconnected");
  });

  it("fails with a plain code when a Credential is missing, wrong, or the program cannot run", async () => {
    manager = new McpConnectionManager({
      secrets: new MemorySecretStore(),
      connectTimeoutMs: 2_000,
    });
    expect(
      await failureCode(
        manager.discover(key, {
          id: "s",
          transport: stdio("require-token", { API_TOKEN: "secret:gone" }),
        }),
      ),
    ).toBe(MCP_CONNECTION_ERROR_CODES.secretMissing);
    expect(manager.status(key)).toBe("failed");
    // Without the right token the program exits before answering.
    expect(
      await failureCode(manager.discover(key, { id: "s", transport: stdio("require-token") })),
    ).toBe(MCP_CONNECTION_ERROR_CODES.connectFailed);
    expect(
      await failureCode(
        manager.discover(key, {
          id: "s",
          transport: { ...stdio("normal"), command: "/no/such/program" },
        }),
      ),
    ).toBe(MCP_CONNECTION_ERROR_CODES.programNotFound);
  });

  it("gives up on a server that never answers", async () => {
    manager = new McpConnectionManager({ secrets: new MemorySecretStore(), connectTimeoutMs: 300 });
    const started = Date.now();
    expect(await failureCode(manager.discover(key, { id: "s", transport: stdio("hang") }))).toBe(
      MCP_CONNECTION_ERROR_CODES.connectTimeout,
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(manager.status(key)).toBe("failed");
  });
});

describe("http connections", () => {
  const key = { projectId: "project-1", serverId: "server-1" };
  const servers: Server[] = [];
  let manager: McpConnectionManager | undefined;
  afterEach(async () => {
    await manager?.closeAll();
    await Promise.all(
      servers.splice(0).map((server) => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
      }),
    );
  });

  async function listen(
    handler: (request: IncomingMessage, response: ServerResponse) => void | Promise<void>,
  ): Promise<string> {
    const server = createServer((request, response) => void handler(request, response));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("No port");
    return `http://127.0.0.1:${String(address.port)}`;
  }

  async function mcpHandler(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const mcp = new McpServer({ name: "remote-fixture", version: "1.0.0" });
    mcp.registerTool(
      "search_footage",
      {
        description: "Searches stock footage.",
        inputSchema: { query: z.string() },
        annotations: { openWorldHint: true },
      },
      async () => ({ content: [] }),
    );
    const transport = new StreamableHTTPServerTransport({});
    response.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(request, response);
  }

  it("sends secret headers and discovers tools", async () => {
    const seen: (string | undefined)[] = [];
    const origin = await listen(async (request, response) => {
      seen.push(request.headers.authorization);
      if (request.headers.authorization !== `Bearer ${TOKEN}`) {
        response.writeHead(401).end();
        return;
      }
      await mcpHandler(request, response);
    });
    const secrets = new MemorySecretStore();
    const ref = newSecretRef();
    await secrets.set(ref, `Bearer ${TOKEN}`);
    manager = new McpConnectionManager({ secrets });
    const result = await manager.discover(key, {
      id: "server-1",
      transport: {
        type: "http",
        url: `${origin}/mcp`,
        headers: { "X-Client": "opencut" },
        secretHeaders: { Authorization: ref },
      },
    });
    expect(result.tools.map((tool) => [tool.name, tool.purpose, tool.hints.openWorld])).toEqual([
      ["search_footage", "Searches stock footage.", true],
    ]);
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((value) => value === `Bearer ${TOKEN}`)).toBe(true);

    manager = new McpConnectionManager({ secrets: new MemorySecretStore() });
    expect(
      await failureCode(
        manager.discover(key, {
          id: "server-1",
          transport: { type: "http", url: `${origin}/mcp`, headers: {}, secretHeaders: {} },
        }),
      ),
    ).toBe(MCP_CONNECTION_ERROR_CODES.connectFailed);
  });

  it("never follows a redirect to another origin with Credentials", async () => {
    const leaked: (string | undefined)[] = [];
    const other = await listen((request, response) => {
      leaked.push(request.headers.authorization);
      response.writeHead(404).end();
    });
    const origin = await listen((_request, response) => {
      response.writeHead(307, { Location: `${other}/mcp` }).end();
    });
    const secrets = new MemorySecretStore();
    const ref = newSecretRef();
    await secrets.set(ref, `Bearer ${TOKEN}`);
    manager = new McpConnectionManager({ secrets, connectTimeoutMs: 2_000 });
    expect(
      await failureCode(
        manager.discover(key, {
          id: "server-1",
          transport: {
            type: "http",
            url: `${origin}/mcp`,
            headers: {},
            secretHeaders: { Authorization: ref },
          },
        }),
      ),
    ).toBe(MCP_CONNECTION_ERROR_CODES.connectFailed);
    expect(leaked).toEqual([]);
  });
});
