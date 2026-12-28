import { createHash, randomUUID } from "node:crypto";

import {
  CONTRACT_SCHEMA_VERSION,
  ToolCallRecordV1Schema,
  type JsonValue,
  type ProposeToolCallRequestV1,
  type ToolCallDecisionRequestV1,
  type ToolCallRecordV1,
  type ToolCallStatus,
} from "@opencut/contracts";
import {
  canTransition,
  checkToolInputs,
  prototypeKeyProblem,
  classifyToolCall,
  containsSecret,
  failureMessage,
  isSensitive,
  isTerminal,
  McpConnectionError,
  summarizeResult,
  TOOL_CALL_ERROR_CODES,
} from "@opencut/mcp-host";
import type { ProjectStoreDatabase } from "@opencut/project-store/database";
import { McpRepository, type ToolCallRow } from "@opencut/project-store/mcp";
import { OutboxRepository } from "@opencut/project-store/repository";
import { runInTransaction } from "@opencut/project-store/transaction";

import type { AiPlanService } from "../ai/ai-plan-service.js";
import { ServiceError } from "../errors.js";
import type { OutboxPublisher } from "../projects/event-publisher.js";
import { appendProjectEvents } from "../projects/project-events.js";
import type { ProjectService } from "../projects/project-service.js";
import type { LocalServiceLogger } from "../server.js";
import type { McpService } from "./mcp-service.js";

/*
 * The Tool Call coordinator (Requirements 5.3–5.8, 10.3, 10.6).
 *
 * 1. Proposal. The AI Editing Agent proposes a server, tool, purpose, and inputs. The
 *    server must be allowed in the Project and the tool must be one it listed. Inputs
 *    are checked against the tool's input description and refused if they contain any
 *    Credential, so the stored record is exactly what would be sent and holds no secret.
 *    OpenCut classifies the risk locally; the proposer cannot.
 * 2. Approval Gate. Sensitive calls wait in `awaiting_approval` until the Creator
 *    approves or denies. A denied call never reaches the server. Read-only calls are
 *    approved by policy and run at once; they are still recorded and shown.
 * 3. Execution. An approved call sends exactly the stored tool name and inputs, once,
 *    with a timeout. Consent is checked again just before sending. Calls are never
 *    replayed: a call interrupted by a restart fails and must be proposed again.
 * 4. Outcome. Results are redacted and size-limited before they are stored. Failures
 *    use fixed messages. Plan items that depend on a call stay blocked unless the call
 *    succeeded and the server is still allowed, so a failed, denied, cancelled, or
 *    revoked call never lets a dependent Project change commit.
 * 5. Revocation and removal fail every open call of that server closed, and cancel any
 *    request in flight, before the connection is closed.
 */

export const TOOL_CALL_SERVICE_ERROR_CODES = {
  callNotFound: "MCP_TOOL_CALL_NOT_FOUND",
  callDecided: "MCP_TOOL_CALL_DECIDED",
  callFinished: "MCP_TOOL_CALL_FINISHED",
  dependencyInvalid: "MCP_DEPENDENCY_INVALID",
  ...TOOL_CALL_ERROR_CODES,
} as const;

export const DEFAULT_TOOL_CALL_TIMEOUT_MS = 60_000;

export interface ToolCallServiceOptions {
  readonly storage: ProjectStoreDatabase;
  readonly publisher: OutboxPublisher;
  readonly projects: ProjectService;
  readonly mcp: McpService;
  readonly plans: AiPlanService;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
  readonly createId?: () => string;
  readonly logger?: LocalServiceLogger;
}

function idFromKey(projectId: string, key: string): string {
  return `call-${createHash("sha256").update(`${projectId}\u0000${key}`).digest("hex").slice(0, 32)}`;
}

interface Running {
  readonly controller: AbortController;
  readonly done: Promise<void>;
}

export class ToolCallService {
  readonly #repository: McpRepository;
  readonly #outbox: OutboxRepository;
  readonly #storage: ProjectStoreDatabase;
  readonly #publisher: OutboxPublisher;
  readonly #projects: ProjectService;
  readonly #mcp: McpService;
  readonly #plans: AiPlanService;
  readonly #timeoutMs: number;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #logger: LocalServiceLogger | undefined;
  readonly #running = new Map<string, Running>();
  #closing = false;

  public constructor(options: ToolCallServiceOptions) {
    this.#storage = options.storage;
    this.#repository = new McpRepository(options.storage.database);
    this.#outbox = new OutboxRepository(options.storage.database);
    this.#publisher = options.publisher;
    this.#projects = options.projects;
    this.#mcp = options.mcp;
    this.#plans = options.plans;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TOOL_CALL_TIMEOUT_MS;
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
    this.#logger = options.logger;
    this.#mcp.onAccessEnded((projectId, serverId, reason) => {
      this.#failOpenCalls(
        projectId,
        serverId,
        reason === "revoked"
          ? TOOL_CALL_ERROR_CODES.consentRevoked
          : TOOL_CALL_ERROR_CODES.serverRemoved,
      );
    });
    this.#plans.setItemGate((projectId, planId, itemId) =>
      this.blockingReason(projectId, planId, itemId),
    );
  }

  /** Fails calls a previous run left approved or running. They are never replayed. */
  public start(): void {
    for (const row of this.#repository.listOpenToolCalls()) {
      if (row.status === "awaiting_approval") continue;
      const record = this.#parse(row);
      this.#transaction(() =>
        this.#write(row, record, "failed", { failureCode: TOOL_CALL_ERROR_CODES.interrupted }),
      );
    }
  }

  public async close(): Promise<void> {
    this.#closing = true;
    const running = [...this.#running.values()];
    for (const item of running) item.controller.abort();
    await Promise.all(running.map((item) => item.done));
  }

  /** Resolves when no call is running. For tests. */
  public async whenIdle(): Promise<void> {
    while (this.#running.size > 0) {
      await Promise.all([...this.#running.values()].map((item) => item.done));
    }
  }

  public list(projectId: string): ToolCallRecordV1[] {
    this.#projects.loadProject(projectId);
    return this.#repository.listToolCalls(projectId).map((row) => this.#public(row));
  }

  public get(projectId: string, callId: string): ToolCallRecordV1 {
    this.#projects.loadProject(projectId);
    return this.#public(this.#requireRow(projectId, callId));
  }

  public async propose(
    projectId: string,
    body: ProposeToolCallRequestV1,
  ): Promise<{ status: number; body: { toolCall: ToolCallRecordV1 }; replayed: boolean }> {
    this.#projects.loadProject(projectId);
    const id = idFromKey(projectId, body.idempotencyKey);
    const replay = this.#repository.getToolCall(id);
    if (replay !== undefined) {
      return { status: 200, body: { toolCall: this.#public(replay) }, replayed: true };
    }
    const server = this.#mcp.getServer(body.serverId);
    this.#mcp.assertGranted(projectId, server.id);
    const tool = server.tools.find((candidate) => candidate.name === body.toolName);
    if (tool === undefined) {
      throw new ServiceError(
        422,
        TOOL_CALL_ERROR_CODES.toolUnknown,
        "The server did not list this tool. Find the server's tools again and retry.",
      );
    }
    const inputs = body.inputs as Record<string, JsonValue>;
    const inputProblem = checkToolInputs(tool.inputSchema, inputs);
    if (inputProblem !== null) {
      throw new ServiceError(422, TOOL_CALL_ERROR_CODES.inputInvalid, inputProblem);
    }
    this.#checkDependencies(projectId, body.planId, body.dependentPlanItemIds);

    const secrets = await this.#mcp.knownSecrets();
    if (containsSecret({ inputs, purpose: body.purpose }, secrets)) {
      throw new ServiceError(
        422,
        TOOL_CALL_ERROR_CODES.inputContainsCredential,
        "The proposed call contains a saved Credential, so OpenCut refused it. Nothing was sent or recorded.",
      );
    }
    // Checked after Credentials, so a call carrying a Credential is always refused as such.
    const prototypeProblem = prototypeKeyProblem(inputs);
    if (prototypeProblem !== null) {
      throw new ServiceError(422, TOOL_CALL_ERROR_CODES.inputInvalid, prototypeProblem);
    }
    // State may have changed while the secret store answered.
    const raced = this.#repository.getToolCall(id);
    if (raced !== undefined) {
      return { status: 200, body: { toolCall: this.#public(raced) }, replayed: true };
    }
    this.#mcp.assertGranted(projectId, server.id);

    const assessment = classifyToolCall(tool, inputs);
    const at = this.#timestamp();
    const status: ToolCallStatus = isSensitive(assessment.risk) ? "awaiting_approval" : "approved";
    const record = ToolCallRecordV1Schema.parse({
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id,
      projectId,
      serverId: server.id,
      serverName: server.name,
      destination: server.destination,
      toolName: tool.name,
      purpose: body.purpose,
      redactedInputs: inputs,
      risk: assessment.risk,
      riskReason: assessment.reason,
      status,
      planId: body.planId,
      dependentPlanItemIds: [...new Set(body.dependentPlanItemIds)],
      result: null,
      failureCode: null,
      failureMessage: null,
      createdAt: at,
      updatedAt: at,
    });
    this.#transaction(() => {
      this.#repository.insertToolCall(this.#row(record, null));
      this.#appendEvent(record);
    });
    if (status === "approved") this.#launch(id);
    return { status: 201, body: { toolCall: record }, replayed: false };
  }

  public decide(
    projectId: string,
    callId: string,
    body: ToolCallDecisionRequestV1,
  ): { toolCall: ToolCallRecordV1; replayed: boolean } {
    this.#projects.loadProject(projectId);
    const row = this.#requireRow(projectId, callId);
    if (row.decisionKey === body.idempotencyKey) {
      return { toolCall: this.#public(row), replayed: true };
    }
    if (row.status !== "awaiting_approval") {
      throw new ServiceError(
        409,
        TOOL_CALL_SERVICE_ERROR_CODES.callDecided,
        "This tool call is no longer waiting for a decision.",
        { details: { status: row.status } },
      );
    }
    if (body.decision === "approved") this.#mcp.assertGranted(projectId, row.serverId);
    const record = this.#parse(row);
    this.#transaction(() => this.#write(row, record, body.decision, {}, body.idempotencyKey));
    const decided = this.#public(this.#requireRow(projectId, callId));
    if (body.decision === "approved") this.#launch(callId);
    return { toolCall: decided, replayed: false };
  }

  /** Stops a call that has not finished. A request in flight is cancelled at the server. */
  public cancel(projectId: string, callId: string): ToolCallRecordV1 {
    this.#projects.loadProject(projectId);
    const row = this.#requireRow(projectId, callId);
    if (row.status === "cancelled") return this.#public(row);
    if (isTerminal(row.status as ToolCallStatus)) {
      throw new ServiceError(
        409,
        TOOL_CALL_SERVICE_ERROR_CODES.callFinished,
        "This tool call has already finished.",
        { details: { status: row.status } },
      );
    }
    this.#transaction(() =>
      this.#write(row, this.#parse(row), "cancelled", {
        failureCode: TOOL_CALL_ERROR_CODES.cancelled,
      }),
    );
    this.#running.get(callId)?.controller.abort();
    return this.#public(this.#requireRow(projectId, callId));
  }

  /**
   * Why a plan item cannot be applied yet, or null. An item is blocked while any call it
   * depends on has not succeeded, or when that call's server is no longer allowed.
   */
  public blockingReason(projectId: string, planId: string, itemId: string): string | null {
    for (const row of this.#repository.listToolCallsForPlan(projectId, planId)) {
      const record = this.#parse(row);
      if (!record.dependentPlanItemIds.includes(itemId)) continue;
      if (record.status !== "succeeded") {
        return isTerminal(record.status)
          ? `This change depends on the tool call "${record.toolName}", which did not succeed. Reject this change or ask for a new plan.`
          : `This change waits for the tool call "${record.toolName}" to finish.`;
      }
      if (!this.#mcp.isGranted(projectId, record.serverId)) {
        return `This change depends on "${record.serverName}", which this project no longer allows.`;
      }
    }
    return null;
  }

  #checkDependencies(projectId: string, planId: string | null, itemIds: readonly string[]): void {
    if (planId === null) {
      if (itemIds.length > 0) {
        throw new ServiceError(
          422,
          TOOL_CALL_SERVICE_ERROR_CODES.dependencyInvalid,
          "Dependent plan items need the plan they belong to.",
        );
      }
      return;
    }
    const plan = this.#plans.get(projectId, planId);
    for (const itemId of itemIds) {
      const item = plan.items.find((candidate) => candidate.id === itemId);
      if (item?.decision !== "pending") {
        throw new ServiceError(
          422,
          TOOL_CALL_SERVICE_ERROR_CODES.dependencyInvalid,
          "A dependent change is not a pending item of this plan.",
        );
      }
    }
  }

  #launch(callId: string): void {
    const controller = new AbortController();
    const done = this.#execute(callId, controller.signal)
      .catch((error: unknown) => {
        this.#logger?.error("A tool call ended unexpectedly", {
          callId,
          error: error instanceof Error ? error.name : "unknown",
        });
      })
      .finally(() => {
        this.#running.delete(callId);
      });
    this.#running.set(callId, { controller, done });
  }

  async #execute(callId: string, signal: AbortSignal): Promise<void> {
    const start = this.#repository.getToolCall(callId);
    if (start?.status !== "approved") return;
    const record = this.#parse(start);
    const key = { projectId: record.projectId, serverId: record.serverId };
    if (this.#closing || !this.#mcp.isGranted(key.projectId, key.serverId)) {
      this.#finish(callId, "failed", {
        failureCode: this.#closing
          ? TOOL_CALL_ERROR_CODES.interrupted
          : TOOL_CALL_ERROR_CODES.consentRevoked,
      });
      return;
    }
    let server;
    try {
      server = this.#mcp.getServer(key.serverId);
    } catch {
      this.#finish(callId, "failed", { failureCode: TOOL_CALL_ERROR_CODES.serverRemoved });
      return;
    }
    this.#transaction(() => {
      const row = this.#repository.getToolCall(callId);
      if (row === undefined || row.status !== "approved") return;
      this.#write(row, this.#parse(row), "running", {});
      if (server.location === "remote") {
        this.#repository.recordTransfer(key.projectId, key.serverId, this.#timestamp());
      }
    });
    if (this.#repository.getToolCall(callId)?.status !== "running") return;

    try {
      const raw = await this.#mcp.connections.callTool(key, server, {
        name: record.toolName,
        arguments: record.redactedInputs as Record<string, unknown>,
        timeoutMs: this.#timeoutMs,
        signal,
      });
      const result = summarizeResult(raw, await this.#mcp.knownSecrets());
      if (!this.#mcp.isGranted(key.projectId, key.serverId)) {
        this.#finish(callId, "failed", { failureCode: TOOL_CALL_ERROR_CODES.consentRevoked });
        return;
      }
      this.#finish(callId, "succeeded", { result });
    } catch (error) {
      const code = this.#closing
        ? TOOL_CALL_ERROR_CODES.interrupted
        : error instanceof McpConnectionError
          ? error.code
          : TOOL_CALL_ERROR_CODES.callFailed;
      this.#finish(callId, "failed", { failureCode: code });
    }
  }

  /** Moves a call to a final state unless it already reached one (cancel, revoke). */
  #finish(
    callId: string,
    status: "succeeded" | "failed",
    changes: { failureCode?: string; result?: JsonValue },
  ): void {
    this.#transaction(() => {
      const row = this.#repository.getToolCall(callId);
      if (row === undefined || !canTransition(row.status as ToolCallStatus, status)) return;
      this.#write(row, this.#parse(row), status, changes);
    });
  }

  #failOpenCalls(projectId: string | null, serverId: string, failureCode: string): void {
    const rows = this.#repository
      .listOpenToolCalls()
      .filter(
        (row) => row.serverId === serverId && (projectId === null || row.projectId === projectId),
      );
    if (rows.length === 0) return;
    this.#transaction(() => {
      for (const row of rows) this.#write(row, this.#parse(row), "failed", { failureCode });
    });
    for (const row of rows) this.#running.get(row.callId)?.controller.abort();
  }

  #write(
    row: ToolCallRow,
    record: ToolCallRecordV1,
    status: ToolCallStatus,
    changes: { failureCode?: string; result?: JsonValue },
    decisionKey: string | null = row.decisionKey,
  ): void {
    if (!canTransition(record.status, status)) {
      throw new ServiceError(
        409,
        TOOL_CALL_SERVICE_ERROR_CODES.callDecided,
        "This tool call cannot change to that state.",
      );
    }
    const next = ToolCallRecordV1Schema.parse({
      ...record,
      status,
      ...(changes.result === undefined ? {} : { result: changes.result }),
      ...(changes.failureCode === undefined
        ? {}
        : {
            failureCode: changes.failureCode,
            failureMessage: failureMessage(changes.failureCode),
          }),
      updatedAt: this.#timestamp(),
    });
    this.#repository.updateToolCall(this.#row(next, decisionKey));
    this.#appendEvent(next);
  }

  #row(record: ToolCallRecordV1, decisionKey: string | null): ToolCallRow {
    return {
      callId: record.id,
      projectId: record.projectId,
      serverId: record.serverId,
      planId: record.planId,
      status: record.status,
      recordJson: JSON.stringify(record),
      decisionKey,
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
    };
  }

  #requireRow(projectId: string, callId: string): ToolCallRow {
    const row = this.#repository.getToolCall(callId);
    if (row?.projectId !== projectId) {
      throw new ServiceError(
        404,
        TOOL_CALL_SERVICE_ERROR_CODES.callNotFound,
        "The tool call does not exist.",
      );
    }
    return row;
  }

  #parse(row: ToolCallRow): ToolCallRecordV1 {
    return ToolCallRecordV1Schema.parse(JSON.parse(row.recordJson));
  }

  /** The record as shown to the Creator. It holds no Credential (see the notes above). */
  #public(row: ToolCallRow): ToolCallRecordV1 {
    return this.#parse(row);
  }

  #appendEvent(record: ToolCallRecordV1): void {
    appendProjectEvents(this.#outbox, this.#createId, record.projectId, record.updatedAt, [
      { type: "mcp.tool_call_changed", payload: record },
    ]);
  }

  #transaction<T>(work: () => T): T {
    const result = runInTransaction(this.#storage.database, work);
    this.#publisher.drain();
    return result;
  }

  #timestamp(): string {
    return this.#now().toISOString();
  }
}
