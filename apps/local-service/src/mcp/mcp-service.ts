import { createHash } from "node:crypto";

import {
  CONTRACT_SCHEMA_VERSION,
  McpServerV1Schema,
  type CreateMcpServerRequestV1,
  type McpConsentRequestV1,
  type McpProjectServerV1,
  type McpServerV1,
  type McpTransportV1,
} from "@opencut/contracts";
import {
  describeDestination,
  McpConfigError,
  McpConnectionError,
  McpConnectionManager,
  newSecretRef,
  redactText,
  redactValue,
  type McpConnectionManagerOptions,
  validateTransport,
  type SecretStore,
} from "@opencut/mcp-host";
import type { ProjectStoreDatabase } from "@opencut/project-store/database";
import { McpRepository } from "@opencut/project-store/mcp";

import { ServiceError } from "../errors.js";
import type { ProjectService } from "../projects/project-service.js";
import type { LocalServiceLogger } from "../server.js";

/*
 * The MCP Server Registry (Requirements 5.1, 5.2, 5.8).
 *
 * Servers are configured once for this computer. Credentials given with a server are
 * written to the secret store and replaced by references before anything is stored;
 * they are never returned, logged, or written to the database.
 *
 * Each Project starts with every server off. A server's tools can be discovered and
 * called from a Project only after the Creator grants consent in that Project. Revoking
 * consent or removing the server first tells listeners (the Tool Call coordinator fails
 * open calls closed), then closes the connection; a discovery that finishes after a
 * revocation is discarded.
 */

/** Called when a Project (or, with `projectId` null, every Project) loses a server. */
export type McpAccessEndedListener = (
  projectId: string | null,
  serverId: string,
  reason: "revoked" | "removed",
) => void;

export const MCP_SERVICE_ERROR_CODES = {
  serverNotFound: "MCP_SERVER_NOT_FOUND",
  invalidConfig: "MCP_CONFIG_INVALID",
  consentRequired: "MCP_CONSENT_REQUIRED",
  secretStoreUnavailable: "MCP_SECRET_STORE_UNAVAILABLE",
} as const;

export interface McpServiceOptions {
  readonly storage: ProjectStoreDatabase;
  readonly projects: ProjectService;
  readonly secrets: SecretStore;
  readonly connections?: McpConnectionManager;
  readonly connectTimeoutMs?: number;
  /** Replaces the SDK transports, for tests. */
  readonly createTransport?: McpConnectionManagerOptions["createTransport"];
  readonly now?: () => Date;
  readonly logger?: LocalServiceLogger;
}

function idFromKey(key: string): string {
  return `mcp-${createHash("sha256").update(key).digest("hex").slice(0, 24)}`;
}

function secretRefsOf(transport: McpTransportV1): string[] {
  return transport.type === "stdio"
    ? Object.values(transport.secretEnv)
    : Object.values(transport.secretHeaders);
}

export class McpService {
  readonly #repository: McpRepository;
  readonly #projects: ProjectService;
  readonly #secrets: SecretStore;
  readonly #connections: McpConnectionManager;
  readonly #now: () => Date;
  readonly #logger: LocalServiceLogger | undefined;
  readonly #accessEnded: McpAccessEndedListener[] = [];

  public constructor(options: McpServiceOptions) {
    this.#repository = new McpRepository(options.storage.database);
    this.#projects = options.projects;
    this.#secrets = options.secrets;
    this.#connections =
      options.connections ??
      new McpConnectionManager({
        secrets: options.secrets,
        ...(options.connectTimeoutMs === undefined
          ? {}
          : { connectTimeoutMs: options.connectTimeoutMs }),
        ...(options.createTransport === undefined
          ? {}
          : { createTransport: options.createTransport }),
      });
    this.#now = options.now ?? (() => new Date());
    this.#logger = options.logger;
  }

  public get connections(): McpConnectionManager {
    return this.#connections;
  }

  public onAccessEnded(listener: McpAccessEndedListener): void {
    this.#accessEnded.push(listener);
  }

  /**
   * Every Credential value of every configured server, for redaction. Values that can no
   * longer be read are skipped; they cannot be sent either.
   */
  public async knownSecrets(): Promise<string[]> {
    const values: string[] = [];
    for (const server of this.listServers()) {
      for (const ref of secretRefsOf(server.transport)) {
        const value = await this.#secrets.get(ref).catch(() => undefined);
        if (value !== undefined) values.push(value);
      }
    }
    return values;
  }

  /** Throws 403 unless the Project currently allows the server. */
  public assertGranted(projectId: string, serverId: string): void {
    this.#requireConsent(projectId, serverId);
  }

  public listServers(): McpServerV1[] {
    return this.#repository
      .listServers()
      .map((row) => McpServerV1Schema.parse(JSON.parse(row.serverJson)));
  }

  public getServer(serverId: string): McpServerV1 {
    const row = this.#repository.getServer(serverId);
    if (row === undefined) {
      throw new ServiceError(
        404,
        MCP_SERVICE_ERROR_CODES.serverNotFound,
        "The MCP server does not exist.",
      );
    }
    return McpServerV1Schema.parse(JSON.parse(row.serverJson));
  }

  public async createServer(
    body: CreateMcpServerRequestV1,
  ): Promise<{ status: number; body: { server: McpServerV1 }; replayed: boolean }> {
    const id = idFromKey(body.idempotencyKey);
    const existing = this.#repository.getServer(id);
    if (existing !== undefined) {
      return {
        status: 200,
        body: { server: McpServerV1Schema.parse(JSON.parse(existing.serverJson)) },
        replayed: true,
      };
    }
    const input = body.transport;
    const secretValues = Object.values(
      input.type === "stdio" ? input.secretEnv : input.secretHeaders,
    );
    // Validate with placeholder references first, so nothing is stored for a bad config.
    const placeholders = (values: Readonly<Record<string, string>>) =>
      Object.fromEntries(Object.keys(values).map((name) => [name, "secret:placeholder"]));
    const draft: McpTransportV1 =
      input.type === "stdio"
        ? { ...input, secretEnv: placeholders(input.secretEnv) }
        : { ...input, secretHeaders: placeholders(input.secretHeaders) };
    try {
      validateTransport(draft, secretValues);
    } catch (error) {
      if (error instanceof McpConfigError) {
        throw new ServiceError(422, MCP_SERVICE_ERROR_CODES.invalidConfig, error.message);
      }
      throw error;
    }

    const stored: string[] = [];
    const store = async (values: Readonly<Record<string, string>>) => {
      const refs: Record<string, string> = {};
      for (const [name, value] of Object.entries(values)) {
        const ref = newSecretRef();
        await this.#secrets.set(ref, value);
        stored.push(ref);
        refs[name] = ref;
      }
      return refs;
    };
    let transport: McpTransportV1;
    try {
      transport =
        input.type === "stdio"
          ? { ...input, secretEnv: await store(input.secretEnv) }
          : { ...input, secretHeaders: await store(input.secretHeaders) };
    } catch {
      await Promise.all(stored.map((ref) => this.#secrets.delete(ref)));
      throw new ServiceError(
        503,
        MCP_SERVICE_ERROR_CODES.secretStoreUnavailable,
        "The system credential store is not available, so the server's Credentials could not be saved safely. Nothing was saved.",
      );
    }

    const at = this.#now().toISOString();
    const server: McpServerV1 = McpServerV1Schema.parse({
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id,
      name: body.name,
      transport,
      ...describeDestination(transport),
      tools: [],
      toolsDiscoveredAt: null,
      lastError: null,
      createdAt: at,
      updatedAt: at,
    });
    try {
      this.#repository.insertServer({
        serverId: id,
        serverJson: JSON.stringify(server),
        createdAt: at,
        updatedAt: at,
      });
    } catch (error) {
      await Promise.all(stored.map((ref) => this.#secrets.delete(ref)));
      throw error;
    }
    return { status: 201, body: { server }, replayed: false };
  }

  /** Closes every connection to the server, deletes its Credentials, and forgets it. */
  public async removeServer(serverId: string): Promise<void> {
    const server = this.getServer(serverId);
    for (const listener of this.#accessEnded) listener(null, serverId, "removed");
    await this.#connections.disconnectServer(serverId);
    this.#repository.deleteServer(serverId);
    await Promise.all(
      secretRefsOf(server.transport).map((ref) =>
        this.#secrets.delete(ref).catch(() => {
          this.#logger?.warn("An MCP Credential could not be deleted from the secret store", {
            serverId,
          });
        }),
      ),
    );
  }

  public listForProject(projectId: string): McpProjectServerV1[] {
    this.#projects.loadProject(projectId);
    return this.listServers().map((server) => this.#projectView(projectId, server));
  }

  public getForProject(projectId: string, serverId: string): McpProjectServerV1 {
    this.#projects.loadProject(projectId);
    return this.#projectView(projectId, this.getServer(serverId));
  }

  /** Whether the Project currently allows this server. */
  public isGranted(projectId: string, serverId: string): boolean {
    return this.#repository.getConsent(projectId, serverId)?.status === "granted";
  }

  public async decideConsent(
    projectId: string,
    serverId: string,
    body: McpConsentRequestV1,
  ): Promise<McpProjectServerV1> {
    this.#projects.loadProject(projectId);
    this.getServer(serverId);
    this.#repository.setConsent({
      projectId,
      serverId,
      status: body.decision === "grant" ? "granted" : "revoked",
      decidedAt: this.#now().toISOString(),
    });
    if (body.decision === "revoke") {
      for (const listener of this.#accessEnded) listener(projectId, serverId, "revoked");
      await this.#connections.disconnect({ projectId, serverId });
    }
    return this.getForProject(projectId, serverId);
  }

  /** Connects for the Project, if allowed, and records the server's tools. */
  public async discover(projectId: string, serverId: string): Promise<McpProjectServerV1> {
    this.#projects.loadProject(projectId);
    const server = this.getServer(serverId);
    this.#requireConsent(projectId, serverId);
    const key = { projectId, serverId };
    try {
      const result = await this.#connections.discover(key, server);
      // Consent may have been revoked while the server was answering.
      if (!this.isGranted(projectId, serverId)) {
        await this.#connections.disconnect(key);
        this.#requireConsent(projectId, serverId);
      }
      // A server could put a Credential it received into its tool list. Tools whose name
      // holds one are left out; purposes and input descriptions are redacted.
      const secrets = await this.knownSecrets();
      const tools = result.tools
        .filter((tool) => redactText(tool.name, secrets) === tool.name)
        .map((tool) => ({
          ...tool,
          purpose: redactText(tool.purpose, secrets),
          inputSchema: redactValue(tool.inputSchema, secrets) as typeof tool.inputSchema,
        }));
      this.#update(serverId, {
        tools,
        toolsDiscoveredAt: this.#now().toISOString(),
        lastError: null,
      });
    } catch (error) {
      if (!(error instanceof McpConnectionError)) throw error;
      this.#update(serverId, { lastError: { code: error.code, message: error.message } });
      throw new ServiceError(502, error.code, error.message);
    }
    return this.getForProject(projectId, serverId);
  }

  public close(): Promise<void> {
    return this.#connections.closeAll();
  }

  #requireConsent(projectId: string, serverId: string): void {
    if (!this.isGranted(projectId, serverId)) {
      throw new ServiceError(
        403,
        MCP_SERVICE_ERROR_CODES.consentRequired,
        "This project has not allowed this MCP server. Allow it in the project's MCP settings first.",
      );
    }
  }

  #update(serverId: string, changes: Partial<McpServerV1>): void {
    const row = this.#repository.getServer(serverId);
    if (row === undefined) return;
    const at = this.#now().toISOString();
    const next = McpServerV1Schema.parse({
      ...JSON.parse(row.serverJson),
      ...changes,
      updatedAt: at,
    });
    this.#repository.updateServer({
      serverId,
      serverJson: JSON.stringify(next),
      createdAt: row.createdAt,
      updatedAt: at,
    });
  }

  #projectView(projectId: string, server: McpServerV1): McpProjectServerV1 {
    const consent = this.#repository.getConsent(projectId, server.id);
    return {
      server,
      consent: consent === undefined ? "not_granted" : consent.status,
      consentDecidedAt: consent?.decidedAt ?? null,
      connection: this.#connections.status({ projectId, serverId: server.id }),
    };
  }
}
