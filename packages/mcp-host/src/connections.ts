import type { McpConnectionStatus, McpTransportV1 } from "@opencut/contracts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode } from "@modelcontextprotocol/sdk/types.js";

import { sanitizeTools, type DiscoveryResult, type RawTool } from "./discovery.js";
import type { SecretStore } from "./secrets.js";

/*
 * Connections to MCP Servers (Requirements 5.1, 5.2, 5.8).
 *
 * A connection belongs to one Project and one server, so revoking consent in one Project
 * never affects another. Credentials are read from the SecretStore only while a
 * connection is opened and are passed straight to the transport; they are never kept on
 * the connection record, logged, or returned.
 *
 * - stdio: the program is started without a shell. Its environment is the SDK's short
 *   list of safe variables (PATH, HOME, USER, LOGNAME, SHELL, TERM on POSIX) plus the
 *   server's configured variables; nothing else from OpenCut's environment. Its stderr is
 *   read and discarded, because it may echo Credentials.
 * - http: Streamable HTTP. Configured headers are sent with every request. Redirects are
 *   followed only to the same origin (the SDK default), so Credentials never go elsewhere.
 *
 * OpenCut announces no client capabilities, so a server cannot ask OpenCut to sample a
 * model, list files, or prompt the Creator.
 *
 * Errors are reported with stable codes and fixed messages. Text from the server or the
 * transport is never shown, since it may contain Credentials or untrusted content.
 */

export const MCP_CONNECTION_ERROR_CODES = {
  secretMissing: "MCP_SECRET_MISSING",
  programNotFound: "MCP_PROGRAM_NOT_FOUND",
  connectFailed: "MCP_CONNECT_FAILED",
  connectTimeout: "MCP_CONNECT_TIMEOUT",
  discoveryFailed: "MCP_DISCOVERY_FAILED",
  closed: "MCP_CONNECTION_CLOSED",
  callTimeout: "MCP_TOOL_TIMEOUT",
  callCancelled: "MCP_TOOL_CALL_CANCELLED",
  callFailed: "MCP_TOOL_CALL_FAILED",
  toolError: "MCP_TOOL_ERROR",
} as const;

export class McpConnectionError extends Error {
  public constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "McpConnectionError";
  }
}

const MESSAGES: Readonly<Record<string, string>> = {
  [MCP_CONNECTION_ERROR_CODES.secretMissing]:
    "A Credential for this server is missing from the system credential store. Remove the server and add it again.",
  [MCP_CONNECTION_ERROR_CODES.programNotFound]:
    "The server program could not be started. Check that the path is correct and the file can be run.",
  [MCP_CONNECTION_ERROR_CODES.connectFailed]: "OpenCut could not connect to the server.",
  [MCP_CONNECTION_ERROR_CODES.connectTimeout]: "The server did not answer in time.",
  [MCP_CONNECTION_ERROR_CODES.discoveryFailed]: "The server did not list its tools.",
  [MCP_CONNECTION_ERROR_CODES.closed]: "The connection to the server closed.",
  [MCP_CONNECTION_ERROR_CODES.callTimeout]: "The tool did not finish in time.",
  [MCP_CONNECTION_ERROR_CODES.callCancelled]: "The call was cancelled.",
  [MCP_CONNECTION_ERROR_CODES.callFailed]: "The tool call failed.",
  [MCP_CONNECTION_ERROR_CODES.toolError]: "The tool reported an error.",
};

function failure(code: string): McpConnectionError {
  return new McpConnectionError(code, MESSAGES[code] ?? "The MCP server could not be used.");
}

export interface McpServerHandle {
  readonly id: string;
  readonly transport: McpTransportV1;
}

/** Secret-free description of what a transport factory must build. */
export interface ResolvedTransport {
  /** The Project and server the connection is for. */
  readonly key: ConnectionKey;
  readonly transport: McpTransportV1;
  /** Configured plus secret environment variables (stdio). */
  readonly env: Readonly<Record<string, string>>;
  /** Configured plus secret headers (http). */
  readonly headers: Readonly<Record<string, string>>;
}

export interface McpConnectionManagerOptions {
  readonly secrets: SecretStore;
  readonly connectTimeoutMs?: number;
  readonly requestTimeoutMs?: number;
  /** Replaces the SDK transports, for tests. */
  readonly createTransport?: (resolved: ResolvedTransport) => Transport;
  readonly onStatusChange?: (key: ConnectionKey, status: McpConnectionStatus) => void;
}

export interface ConnectionKey {
  readonly projectId: string;
  readonly serverId: string;
}

interface Connection {
  status: McpConnectionStatus;
  client: Client | null;
  opening: Promise<Client> | null;
}

const MAX_TOOL_PAGES = 20;

function keyOf(key: ConnectionKey): string {
  return `${key.projectId}\u0000${key.serverId}`;
}

function defaultTransport(resolved: ResolvedTransport): Transport {
  const { transport } = resolved;
  if (transport.type === "stdio") {
    const stdio = new StdioClientTransport({
      command: transport.command,
      args: [...transport.args],
      env: { ...resolved.env },
      ...(transport.cwd === null ? {} : { cwd: transport.cwd }),
      stderr: "pipe",
    });
    // Drain stderr so the server never blocks on it; its contents are not kept.
    stdio.stderr?.on("data", () => undefined);
    return stdio;
  }
  return new StreamableHTTPClientTransport(new URL(transport.url), {
    requestInit: { headers: { ...resolved.headers } },
  });
}

export class McpConnectionManager {
  readonly #secrets: SecretStore;
  readonly #connectTimeoutMs: number;
  readonly #requestTimeoutMs: number;
  readonly #createTransport: (resolved: ResolvedTransport) => Transport;
  readonly #onStatusChange: McpConnectionManagerOptions["onStatusChange"];
  readonly #connections = new Map<string, Connection>();

  public constructor(options: McpConnectionManagerOptions) {
    this.#secrets = options.secrets;
    this.#connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 30_000;
    this.#createTransport = options.createTransport ?? defaultTransport;
    this.#onStatusChange = options.onStatusChange;
  }

  public status(key: ConnectionKey): McpConnectionStatus {
    return this.#connections.get(keyOf(key))?.status ?? "disconnected";
  }

  /** The connected client, if any. */
  public client(key: ConnectionKey): Client | undefined {
    const connection = this.#connections.get(keyOf(key));
    return connection?.status === "connected" ? (connection.client ?? undefined) : undefined;
  }

  /** Connects if needed, then lists the server's tools. */
  public async discover(key: ConnectionKey, server: McpServerHandle): Promise<DiscoveryResult> {
    const client = await this.connect(key, server);
    const raw: RawTool[] = [];
    try {
      let cursor: string | undefined;
      for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
        const result = await client.listTools(cursor === undefined ? {} : { cursor }, {
          timeout: this.#requestTimeoutMs,
        });
        raw.push(...(result.tools as RawTool[]));
        cursor = result.nextCursor;
        if (cursor === undefined) break;
      }
    } catch {
      await this.disconnect(key, "failed");
      throw failure(MCP_CONNECTION_ERROR_CODES.discoveryFailed);
    }
    return sanitizeTools(server.id, raw);
  }

  /**
   * Calls one tool with exactly the given arguments, once. The SDK sends a cancellation
   * notification to the server when `signal` aborts or the timeout passes. A result
   * marked `isError` is reported as MCP_TOOL_ERROR; its text is not shown.
   */
  public async callTool(
    key: ConnectionKey,
    server: McpServerHandle,
    call: {
      readonly name: string;
      readonly arguments: Readonly<Record<string, unknown>>;
      readonly timeoutMs: number;
      readonly signal: AbortSignal;
    },
  ): Promise<unknown> {
    const client = await this.connect(key, server);
    if (call.signal.aborted) throw failure(MCP_CONNECTION_ERROR_CODES.callCancelled);
    let result: { isError?: unknown };
    try {
      result = (await client.callTool(
        { name: call.name, arguments: { ...call.arguments } },
        undefined,
        { timeout: call.timeoutMs, signal: call.signal },
      )) as { isError?: unknown };
    } catch (error) {
      if (call.signal.aborted) throw failure(MCP_CONNECTION_ERROR_CODES.callCancelled);
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? (error as { code: unknown }).code
          : undefined;
      throw failure(
        code === ErrorCode.RequestTimeout
          ? MCP_CONNECTION_ERROR_CODES.callTimeout
          : code === ErrorCode.ConnectionClosed
            ? MCP_CONNECTION_ERROR_CODES.closed
            : MCP_CONNECTION_ERROR_CODES.callFailed,
      );
    }
    if (result.isError === true) throw failure(MCP_CONNECTION_ERROR_CODES.toolError);
    return result;
  }

  public connect(key: ConnectionKey, server: McpServerHandle): Promise<Client> {
    const id = keyOf(key);
    const existing = this.#connections.get(id);
    if (existing?.status === "connected" && existing.client !== null)
      return Promise.resolve(existing.client);
    if (existing?.opening !== null && existing?.opening !== undefined) return existing.opening;
    const connection: Connection = { status: "connecting", client: null, opening: null };
    this.#connections.set(id, connection);
    this.#onStatusChange?.(key, "connecting");
    connection.opening = this.#open(key, server, connection).finally(() => {
      connection.opening = null;
    });
    return connection.opening;
  }

  async #open(
    key: ConnectionKey,
    server: McpServerHandle,
    connection: Connection,
  ): Promise<Client> {
    const resolved = await this.#resolve(key, server.transport).catch((error: unknown) => {
      this.#setStatus(key, connection, "failed");
      throw error;
    });
    const client = new Client({ name: "OpenCut", version: "0.0.0" }, { capabilities: {} });
    client.onclose = () => {
      if (this.#connections.get(keyOf(key)) === connection && connection.status === "connected") {
        connection.client = null;
        this.#setStatus(key, connection, "disconnected");
      }
    };
    client.onerror = () => undefined;
    let transport: Transport;
    try {
      transport = this.#createTransport(resolved);
    } catch {
      this.#setStatus(key, connection, "failed");
      throw failure(MCP_CONNECTION_ERROR_CODES.connectFailed);
    }
    try {
      await client.connect(transport, { timeout: this.#connectTimeoutMs });
    } catch (error) {
      await client.close().catch(() => undefined);
      this.#setStatus(key, connection, "failed");
      const code =
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code: unknown }).code === "ENOENT"
          ? MCP_CONNECTION_ERROR_CODES.programNotFound
          : error instanceof Error && /timed? ?out/i.test(error.message)
            ? MCP_CONNECTION_ERROR_CODES.connectTimeout
            : MCP_CONNECTION_ERROR_CODES.connectFailed;
      throw failure(code);
    }
    if (this.#connections.get(keyOf(key)) !== connection) {
      // Disconnected while connecting.
      await client.close().catch(() => undefined);
      throw failure(MCP_CONNECTION_ERROR_CODES.closed);
    }
    connection.client = client;
    this.#setStatus(key, connection, "connected");
    return client;
  }

  async #resolve(key: ConnectionKey, transport: McpTransportV1): Promise<ResolvedTransport> {
    const fill = async (refs: Readonly<Record<string, string>>) => {
      const values: Record<string, string> = {};
      for (const [name, ref] of Object.entries(refs)) {
        const value = await this.#secrets.get(ref);
        if (value === undefined) throw failure(MCP_CONNECTION_ERROR_CODES.secretMissing);
        values[name] = value;
      }
      return values;
    };
    if (transport.type === "stdio") {
      return {
        key,
        transport,
        env: { ...transport.env, ...(await fill(transport.secretEnv)) },
        headers: {},
      };
    }
    return {
      key,
      transport,
      env: {},
      headers: { ...transport.headers, ...(await fill(transport.secretHeaders)) },
    };
  }

  #setStatus(key: ConnectionKey, connection: Connection, status: McpConnectionStatus): void {
    connection.status = status;
    this.#onStatusChange?.(key, status);
  }

  /** Closes a connection. A connection being opened is abandoned and closed when ready. */
  public async disconnect(
    key: ConnectionKey,
    status: "disconnected" | "failed" = "disconnected",
  ): Promise<void> {
    const id = keyOf(key);
    const connection = this.#connections.get(id);
    if (connection === undefined) return;
    this.#connections.delete(id);
    const client = connection.client;
    connection.client = null;
    connection.status = status;
    this.#onStatusChange?.(key, status);
    await client?.close().catch(() => undefined);
  }

  /** Closes every connection of a server, in every Project. */
  public async disconnectServer(serverId: string): Promise<void> {
    const keys = [...this.#connections.keys()]
      .map((id) => {
        const [projectId = "", connectionServerId = ""] = id.split("\u0000");
        return { projectId, serverId: connectionServerId };
      })
      .filter((key) => key.serverId === serverId);
    await Promise.all(keys.map((key) => this.disconnect(key)));
  }

  public async closeAll(): Promise<void> {
    const keys = [...this.#connections.keys()].map((id) => {
      const [projectId = "", serverId = ""] = id.split("\u0000");
      return { projectId, serverId };
    });
    await Promise.all(keys.map((key) => this.disconnect(key)));
  }
}
