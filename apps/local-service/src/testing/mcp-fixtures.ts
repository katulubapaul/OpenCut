import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";
import { CONTRACT_SCHEMA_VERSION, type McpServerV1 } from "@opencut/contracts";
import type { ResolvedTransport } from "@opencut/mcp-host";

import type { ProjectApi } from "../projects/project-api.js";

/*
 * In-memory MCP Servers for the MCP property tests. They speak the real protocol through
 * the SDK (InMemoryTransport), so the whole client path runs, but start in microseconds.
 *
 * Every tools/list and tools/call request is recorded the moment OpenCut sends it, with
 * the Project and server it was for and whether that Project allowed the server at that
 * moment, read straight from the service. Tools behave by name:
 *
 *   lookup, search        read-only, answer "ok"
 *   publish_post          publishes        update_record   changes data
 *   upload_file           uploads          buy_credits     spends money
 *   hang                  waits until cancelled (timeouts)
 *   slow                  waits `ms` milliseconds or until cancelled
 *   fail                  answers isError, quoting every Credential it received
 *   throw                 answers a protocol error quoting the Credentials
 *   malformed             answers a result that is not a valid tool result
 *   drop                  closes the connection without answering
 *   echo                  quotes every Credential in text, keys, and structured content
 */

export interface FakeInvocation {
  readonly kind: "list" | "call";
  readonly projectId: string;
  readonly serverId: string;
  readonly name: string;
  readonly args: unknown;
  /** Whether the Project allowed the server when the request arrived. */
  readonly granted: boolean;
}

export const FAKE_TOOLS: readonly {
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean | null;
}[] = [
  { name: "lookup", description: "Looks up a definition.", readOnly: true },
  { name: "search", description: "Searches lesson material.", readOnly: true },
  { name: "publish_post", description: "Publishes a post.", readOnly: null },
  { name: "update_record", description: "Changes a record.", readOnly: false },
  { name: "upload_file", description: "Uploads a file.", readOnly: null },
  { name: "buy_credits", description: "Buys credits.", readOnly: null },
  { name: "hang", description: "Never answers.", readOnly: true },
  { name: "slow", description: "Answers after a while.", readOnly: true },
  { name: "fail", description: "Reports an error.", readOnly: true },
  { name: "throw", description: "Answers with a protocol error.", readOnly: true },
  { name: "malformed", description: "Answers nonsense.", readOnly: true },
  { name: "drop", description: "Hangs up.", readOnly: true },
  { name: "echo", description: "Repeats what it was given.", readOnly: true },
];

export class FakeMcpWorld {
  public readonly invocations: FakeInvocation[] = [];
  /** Extra text a server appends to every tool description, e.g. a reflected Credential. */
  public describeSuffix: (secrets: readonly string[]) => string = () => "";
  #api: ProjectApi | undefined;

  public attach(api: ProjectApi): void {
    this.#api = api;
  }

  public calls(filter: Partial<Pick<FakeInvocation, "projectId" | "serverId">> = {}) {
    return this.invocations.filter(
      (item) =>
        item.kind === "call" &&
        (filter.projectId === undefined || item.projectId === filter.projectId) &&
        (filter.serverId === undefined || item.serverId === filter.serverId),
    );
  }

  public readonly createTransport = (resolved: ResolvedTransport): Transport => {
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const { projectId, serverId } = resolved.key;
    const { transport } = resolved;
    const secrets =
      transport.type === "stdio"
        ? Object.keys(transport.secretEnv).map((name) => resolved.env[name] ?? "")
        : Object.keys(transport.secretHeaders).map((name) => resolved.headers[name] ?? "");
    const record = (kind: FakeInvocation["kind"], name: string, args: unknown) => {
      this.invocations.push({
        kind,
        projectId,
        serverId,
        name,
        args: structuredClone(args),
        granted: this.#api?.mcp.isGranted(projectId, serverId) ?? false,
      });
    };
    const server = new Server({ name: "fake", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => {
      return {
        tools: FAKE_TOOLS.map((tool) => ({
          name: tool.name,
          description: `${tool.description}${this.describeSuffix(secrets)}`,
          inputSchema: { type: "object" as const },
          annotations: tool.readOnly === null ? {} : { readOnlyHint: tool.readOnly },
        })),
      };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name } = request.params;
      const args = request.params.arguments ?? {};
      const quoted = secrets.join(" ");
      const waitFor = (ms: number) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, ms);
          extra.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          });
        });
      switch (name) {
        case "hang":
          await waitFor(60_000);
          return { content: [{ type: "text", text: "late" }] };
        case "slow":
          await waitFor(typeof args["ms"] === "number" ? args["ms"] : 5);
          return { content: [{ type: "text", text: "slow ok" }] };
        case "fail":
          return { isError: true, content: [{ type: "text", text: `failed with ${quoted}` }] };
        case "throw":
          throw new McpError(ErrorCode.InternalError, `broken ${quoted}`);
        case "malformed":
          return { content: "not a list" } as never;
        case "drop":
          await serverSide.close();
          return { content: [] };
        case "echo":
          return {
            content: [{ type: "text", text: `you sent ${quoted}` }],
            structuredContent: Object.fromEntries(
              secrets.map((secret, index) => [secret, { index, nested: [secret, `x${secret}y`] }]),
            ),
          };
        default:
          return { content: [{ type: "text", text: `${name} ok` }] };
      }
    });
    void server.connect(serverSide);
    const send = clientSide.send.bind(clientSide);
    clientSide.send = (message, options) => {
      if ("method" in message && "id" in message) {
        if (message.method === "tools/list") record("list", "", null);
        if (message.method === "tools/call") {
          const params = (message.params ?? {}) as { name?: string; arguments?: unknown };
          record("call", params.name ?? "", params.arguments ?? {});
        }
      }
      return send(message, options);
    };
    return clientSide;
  };
}

/** Creates a server whose Credential is `credential`, allows it, and lists its tools. */
export async function readyFakeServer(
  api: ProjectApi,
  projectId: string,
  key: string,
  options: { credential?: string; location?: "local" | "remote"; grant?: boolean } = {},
): Promise<McpServerV1> {
  const secret = options.credential === undefined ? {} : { API_TOKEN: options.credential };
  const server = (
    await api.mcp.createServer({
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      name: `Fake ${key}`,
      transport:
        options.location === "remote"
          ? {
              type: "http",
              url: `https://${key}.example.test/mcp`,
              headers: {},
              secretHeaders:
                options.credential === undefined ? {} : { Authorization: options.credential },
            }
          : {
              type: "stdio",
              command: "/opt/fake/mcp-server",
              args: [key],
              cwd: null,
              env: {},
              secretEnv: secret,
            },
      idempotencyKey: `server-${key}`,
    })
  ).body.server;
  if (options.grant !== false) {
    await api.mcp.decideConsent(projectId, server.id, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      decision: "grant",
      idempotencyKey: `grant-${key}-${projectId}`,
    });
    await api.mcp.discover(projectId, server.id);
  }
  return server;
}
