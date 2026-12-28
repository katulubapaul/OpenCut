import { createHash, randomUUID } from "node:crypto";

import {
  AiDisclosureV1Schema,
  CONTRACT_SCHEMA_VERSION,
  EditPlanV1Schema,
  type AiDisclosureResponseV1,
  type AiDisclosureV1,
  type AiProviderInfoV1,
  type CreateAiDisclosureRequestV1,
  type CreateEditPlanRequestV1,
  type EditPlanDecisionRequestV1,
  type EditPlanDecisionResponseV1,
  type EditPlanItemV1,
  type EditPlanV1,
  type ProjectSnapshotV1,
  type TimeRange,
} from "@opencut/contracts";
import {
  abortable,
  AI_PLAN_ERROR_CODES,
  AiPlanningError,
  buildPlanningContext,
  compileDraft,
  DRAFT_OPERATIONS,
  mergeRemoved,
  normalizeRanges,
  rebaseItem,
  rangesEqual,
  type AiPlanningProvider,
  type DraftItem,
} from "@opencut/ai-orchestrator";
import { AiPlanRepository, type AiPlanRow } from "@opencut/project-store/ai-plans";
import type { ProjectStoreDatabase } from "@opencut/project-store/database";
import { OutboxRepository } from "@opencut/project-store/repository";
import { runInTransaction } from "@opencut/project-store/transaction";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import type { OutboxPublisher } from "../projects/event-publisher.js";
import { appendProjectEvents } from "../projects/project-events.js";
import type { ProjectService } from "../projects/project-service.js";
import type { LocalServiceLogger } from "../server.js";

/*
 * AI Edit Plans (Requirements 4.1, 4.2, 4.7, 10.1, 10.2).
 *
 * 1. A disclosure records which provider would receive what: destination, content
 *    categories, the selected Timeline ranges, and the exact context JSON. It says
 *    whether this is the first transfer of this Project's content to that provider.
 * 2. Creating a plan uses one disclosure. The context is rebuilt from the current Project
 *    and must equal the disclosed context byte for byte, so the provider receives
 *    exactly what the Creator reviewed. If the Project changed since, nothing is sent.
 * 3. The provider's draft is validated and compiled into Edit Commands that are checked
 *    against the Project the plan was made for. The Project is never changed here; only
 *    approved items are applied, through the normal command pipeline (task 7.3).
 */

export const AI_SERVICE_ERROR_CODES = {
  providerUnknown: "AI_PROVIDER_UNKNOWN",
  disclosureNotFound: "AI_DISCLOSURE_NOT_FOUND",
  disclosureUsed: "AI_DISCLOSURE_USED",
  disclosureMismatch: "AI_DISCLOSURE_MISMATCH",
  contextChanged: "AI_CONTEXT_CHANGED",
  planNotFound: "AI_PLAN_NOT_FOUND",
  planNotReady: "AI_PLAN_NOT_READY",
  itemNotFound: "AI_ITEM_NOT_FOUND",
  itemDecided: "AI_ITEM_ALREADY_DECIDED",
  itemStale: "AI_ITEM_STALE",
  itemBlocked: "AI_ITEM_BLOCKED",
} as const;

/** Returns why a plan item cannot be applied yet (it waits for a Tool Call), or null. */
export type PlanItemGate = (projectId: string, planId: string, itemId: string) => string | null;

export const STALE_MESSAGE =
  "The timeline changed after this plan was made, so this change can no longer be applied. Ask for a new plan.";

export const DEFAULT_AI_TIMEOUT_MS = 120_000;

/** Server-side plan state: what each item does, and the Project revision it fits. */
export interface PlanState {
  /** Compiled operations by item ID, with real Track and Clip IDs. */
  readonly operations: Readonly<Record<string, DraftItem>>;
  /** Project revision the plan was made for. */
  readonly revision: number;
  /** Timeline ranges removed by applied items, in the plan's original time. */
  readonly removed: readonly TimeRange[];
  /** The variant the plan edits and a fingerprint of it as the plan last left it. */
  readonly variantId: string;
  readonly variantHash: string;
}

/** A fingerprint of the active Timeline variant; changes when anything in it changes. */
export function variantFingerprint(snapshot: ProjectSnapshotV1, variantId: string): string {
  return createHash("sha256")
    .update(JSON.stringify(snapshot.variants[variantId] ?? null))
    .digest("hex");
}

export interface AiPlanServiceOptions {
  readonly storage: ProjectStoreDatabase;
  readonly publisher: OutboxPublisher;
  readonly projects: ProjectService;
  readonly providers: readonly AiPlanningProvider[];
  readonly timeoutMs?: number;
  readonly now?: () => Date;
  readonly createId?: () => string;
  readonly logger?: LocalServiceLogger;
}

function idFromKey(prefix: string, projectId: string, key: string): string {
  return `${prefix}-${createHash("sha256").update(`${projectId}\u0000${key}`).digest("hex").slice(0, 32)}`;
}

function shortText(value: string | null | undefined, max = 200): string | null {
  if (value === null || value === undefined) return null;
  const cleaned = Array.from(value)
    .filter((char) => (char.codePointAt(0) ?? 0) >= 0x20)
    .join("")
    .trim();
  return cleaned.length === 0 ? null : cleaned.slice(0, max);
}

export class AiPlanService {
  readonly #repository: AiPlanRepository;
  readonly #outbox: OutboxRepository;
  readonly #storage: ProjectStoreDatabase;
  readonly #publisher: OutboxPublisher;
  readonly #projects: ProjectService;
  readonly #providers: Map<string, AiPlanningProvider>;
  readonly #timeoutMs: number;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #logger: LocalServiceLogger | undefined;
  readonly #running = new Map<string, { controller: AbortController; done: Promise<void> }>();
  #closing = false;
  #itemGate: PlanItemGate = () => null;

  public constructor(options: AiPlanServiceOptions) {
    this.#storage = options.storage;
    this.#repository = new AiPlanRepository(options.storage.database);
    this.#outbox = new OutboxRepository(options.storage.database);
    this.#publisher = options.publisher;
    this.#projects = options.projects;
    this.#providers = new Map(options.providers.map((provider) => [provider.info.id, provider]));
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS;
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
    this.#logger = options.logger;
  }

  /** Lets the Tool Call coordinator hold back items that depend on a Tool Call. */
  public setItemGate(gate: PlanItemGate): void {
    this.#itemGate = gate;
  }

  public listProviders(): AiProviderInfoV1[] {
    return [...this.#providers.values()].map((provider) => structuredClone(provider.info));
  }

  /** Plans left drafting by an unexpected exit fail as interrupted. */
  public start(): void {
    for (const row of this.#repository.listDrafts()) {
      const plan = this.#parsePlan(row);
      this.#transaction(() =>
        this.#writePlan(plan, this.#parseState(row), {
          status: "failed",
          error: {
            code: AI_PLAN_ERROR_CODES.interrupted,
            message: "OpenCut stopped before the plan was ready. Nothing was changed.",
          },
        }),
      );
    }
  }

  public async close(): Promise<void> {
    this.#closing = true;
    const running = [...this.#running.values()];
    for (const entry of running) entry.controller.abort();
    await Promise.allSettled(running.map((entry) => entry.done));
  }

  public async whenIdle(): Promise<void> {
    while (this.#running.size > 0)
      await Promise.allSettled([...this.#running.values()].map((entry) => entry.done));
  }

  public createDisclosure(
    projectId: string,
    body: CreateAiDisclosureRequestV1,
  ): { status: number; body: AiDisclosureResponseV1; replayed: boolean } {
    const id = idFromKey("ai-disclosure", projectId, body.idempotencyKey);
    const existing = this.#repository.getDisclosure(projectId, id);
    if (existing !== undefined) {
      const disclosure = AiDisclosureV1Schema.parse(JSON.parse(existing.disclosureJson));
      return {
        status: 200,
        body: {
          disclosure,
          firstTransfer: this.#isFirstTransfer(projectId, disclosure.providerId),
        },
        replayed: true,
      };
    }
    const provider = this.#requireProvider(body.providerId);
    const snapshot = this.#projects.loadProject(projectId);
    const selectedRanges = this.#normalizeSelection(snapshot, body.selectedRanges);
    const built = buildPlanningContext(snapshot, selectedRanges);
    const disclosure: AiDisclosureV1 = {
      id,
      projectId,
      providerId: provider.info.id,
      destination: provider.info.destination,
      contentCategories: [...provider.info.contentCategories],
      selectedRanges,
      contextPreview: built.serialized,
      createdAt: this.#timestamp(),
      usedByPlanId: null,
    };
    this.#repository.insertDisclosure(
      {
        disclosureId: id,
        projectId,
        disclosureJson: JSON.stringify(disclosure),
        usedByPlanId: null,
      },
      disclosure.createdAt,
    );
    return {
      status: 201,
      body: { disclosure, firstTransfer: this.#isFirstTransfer(projectId, provider.info.id) },
      replayed: false,
    };
  }

  public createPlan(
    projectId: string,
    body: CreateEditPlanRequestV1,
  ): { status: number; body: { plan: EditPlanV1 }; replayed: boolean } {
    if (this.#closing)
      throw new ServiceError(
        503,
        SERVICE_ERROR_CODES.serviceShuttingDown,
        "The local service is shutting down.",
      );
    const planId = idFromKey("plan", projectId, body.idempotencyKey);
    const replay = this.#repository.getPlan(projectId, planId);
    if (replay !== undefined)
      return { status: 200, body: { plan: this.#parsePlan(replay) }, replayed: true };

    const row = this.#repository.getDisclosure(projectId, body.disclosureRecordId);
    if (row === undefined) {
      throw new ServiceError(
        404,
        AI_SERVICE_ERROR_CODES.disclosureNotFound,
        "Review what will be sent before asking for a plan.",
      );
    }
    if (row.usedByPlanId !== null) {
      throw new ServiceError(
        409,
        AI_SERVICE_ERROR_CODES.disclosureUsed,
        "This review was already used. Each request needs its own review.",
      );
    }
    const disclosure = AiDisclosureV1Schema.parse(JSON.parse(row.disclosureJson));
    const snapshot = this.#projects.loadProject(projectId);
    if (body.expectedRevision !== snapshot.revision) {
      throw new ServiceError(
        409,
        SERVICE_ERROR_CODES.revisionConflict,
        "The project changed. Review what will be sent again.",
        { currentRevision: snapshot.revision },
      );
    }
    const selectedRanges = this.#normalizeSelection(snapshot, body.selectedRanges);
    if (!rangesEqual(selectedRanges, disclosure.selectedRanges)) {
      throw new ServiceError(
        422,
        AI_SERVICE_ERROR_CODES.disclosureMismatch,
        "The request does not match what you reviewed. Nothing was sent.",
      );
    }
    const provider = this.#requireProvider(disclosure.providerId);
    const built = buildPlanningContext(snapshot, selectedRanges);
    if (built.serialized !== disclosure.contextPreview) {
      throw new ServiceError(
        409,
        AI_SERVICE_ERROR_CODES.contextChanged,
        "The project changed since you reviewed what will be sent. Review it again. Nothing was sent.",
        { currentRevision: snapshot.revision },
      );
    }

    const at = this.#timestamp();
    const plan: EditPlanV1 = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: planId,
      projectId,
      request: body.request,
      status: "draft",
      baseRevision: snapshot.revision,
      items: [],
      omittedItems: [],
      suggestions: [],
      error: null,
      disclosureRecordId: disclosure.id,
      providerMetadata: { provider: provider.info.id, model: null, requestId: null, details: {} },
      createdAt: at,
      updatedAt: at,
    };
    const state: PlanState = {
      operations: {},
      revision: snapshot.revision,
      removed: [],
      variantId: snapshot.activeVariantId,
      variantHash: variantFingerprint(snapshot, snapshot.activeVariantId),
    };
    this.#transaction(() => {
      if (
        !this.#repository.useDisclosure(
          disclosure.id,
          planId,
          JSON.stringify({ ...disclosure, usedByPlanId: planId }),
        )
      ) {
        throw new ServiceError(
          409,
          AI_SERVICE_ERROR_CODES.disclosureUsed,
          "This review was already used. Each request needs its own review.",
        );
      }
      this.#repository.insertPlan(this.#row(plan, state));
      this.#appendEvent(plan);
      if (provider.info.location === "remote")
        this.#repository.recordTransfer(projectId, provider.info.id, at);
    });
    this.#launch(plan, state, provider, snapshot, built);
    return { status: 202, body: { plan }, replayed: false };
  }

  public list(projectId: string): EditPlanV1[] {
    const snapshot = this.#projects.loadProject(projectId);
    return this.#repository.listPlans(projectId).map((row) => this.#refreshStale(row, snapshot));
  }

  public get(projectId: string, planId: string): EditPlanV1 {
    return this.#refreshStale(
      this.#requireRow(projectId, planId),
      this.#projects.loadProject(projectId),
    );
  }

  /**
   * Approves or rejects items. Rejected items change nothing. Each approved item is
   * re-anchored to the Timeline as it is now and applied as its own edit with the actor
   * `ai`, so each one is a separate Edit History entry that can be undone. Items that can
   * no longer be applied become `stale` and are reported; the Project is never changed by
   * a stale item.
   */
  public decide(
    projectId: string,
    planId: string,
    body: EditPlanDecisionRequestV1,
  ): EditPlanDecisionResponseV1 {
    const snapshot = this.#projects.loadProject(projectId);
    if (body.expectedRevision !== snapshot.revision) {
      throw new ServiceError(
        409,
        SERVICE_ERROR_CODES.revisionConflict,
        "The project changed. Reload it and try again.",
        { currentRevision: snapshot.revision },
      );
    }
    const row = this.#requireRow(projectId, planId);
    let plan = this.#refreshStale(row, snapshot);
    let state = this.#parseState(this.#requireRow(projectId, planId));
    if (plan.status === "draft" || plan.status === "failed") {
      throw new ServiceError(
        409,
        AI_SERVICE_ERROR_CODES.planNotReady,
        "This plan is not ready to be decided.",
      );
    }
    const seen = new Set<string>();
    for (const decision of body.decisions) {
      if (!plan.items.some((item) => item.id === decision.itemId)) {
        throw new ServiceError(
          404,
          AI_SERVICE_ERROR_CODES.itemNotFound,
          "A change in the request is not part of this plan.",
        );
      }
      if (seen.has(decision.itemId)) {
        throw new ServiceError(
          422,
          SERVICE_ERROR_CODES.invalidRequest,
          "Each change can be decided once per request.",
        );
      }
      seen.add(decision.itemId);
      const item = plan.items.find((candidate) => candidate.id === decision.itemId);
      if (decision.decision === "approved" && item?.decision === "pending") {
        const blocked = this.#itemGate(projectId, planId, decision.itemId);
        if (blocked !== null) {
          throw new ServiceError(409, AI_SERVICE_ERROR_CODES.itemBlocked, blocked, {
            details: { itemId: decision.itemId },
          });
        }
      }
    }

    const results: EditPlanDecisionResponseV1["results"][number][] = [];
    const record = (
      itemId: string,
      outcome: "applied" | "rejected" | "stale",
      message: string | null,
    ) => {
      results.push({ itemId, outcome, message });
    };
    const setItem = (
      current: EditPlanV1,
      itemId: string,
      decision: EditPlanItemV1["decision"],
    ): EditPlanV1 => ({
      ...current,
      items: current.items.map((item) => (item.id === itemId ? { ...item, decision } : item)),
    });
    const settle = (current: EditPlanV1): EditPlanV1["status"] => {
      const pending = current.items.some((item) => item.decision === "pending");
      const applied = current.items.some((item) => item.decision === "applied");
      if (pending) return applied ? "partially_applied" : "ready";
      return applied ? "applied" : "cancelled";
    };

    const approved: { item: EditPlanItemV1 }[] = [];
    for (const decision of body.decisions) {
      const item = plan.items.find((candidate) => candidate.id === decision.itemId);
      if (item === undefined) continue;
      if (decision.decision === "rejected") {
        if (item.decision === "pending" || item.decision === "stale") {
          plan = setItem(plan, item.id, "rejected");
          record(item.id, "rejected", null);
        } else if (item.decision === "rejected") {
          record(item.id, "rejected", null);
        } else {
          throw new ServiceError(
            409,
            AI_SERVICE_ERROR_CODES.itemDecided,
            "This change was already applied and cannot be rejected. Undo it instead.",
          );
        }
        continue;
      }
      if (item.decision === "applied") {
        record(item.id, "applied", null);
      } else if (item.decision === "stale") {
        record(item.id, "stale", STALE_MESSAGE);
      } else if (item.decision === "rejected") {
        throw new ServiceError(
          409,
          AI_SERVICE_ERROR_CODES.itemDecided,
          "This change was already rejected. Ask for a new plan to reconsider it.",
        );
      } else {
        approved.push({ item });
      }
    }
    if (results.some((result) => result.outcome === "rejected")) {
      this.#transaction(() => {
        plan = this.#writePlan(plan, state, { items: plan.items, status: settle(plan) });
      });
    }

    // Removals first, latest first; everything else keeps the plan's order.
    const removalStart = (item: EditPlanItemV1) =>
      state.operations[item.id]?.op === "remove_range" ? (item.affectedRange?.startUs ?? 0) : null;
    const ordered = [...approved].sort((a, b) => {
      const left = removalStart(a.item);
      const right = removalStart(b.item);
      if (left !== null && right !== null) return right - left;
      if (left !== null) return -1;
      if (right !== null) return 1;
      return 0;
    });

    for (const { item } of ordered) {
      const operation = state.operations[item.id];
      const current = this.#projects.loadProject(projectId);
      const rebased =
        operation === undefined
          ? ({ ok: false, reason: STALE_MESSAGE } as const)
          : rebaseItem(current, item, operation, state.removed);
      if (!rebased.ok) {
        plan = this.#markStale(plan, state, item.id);
        record(item.id, "stale", rebased.reason);
        continue;
      }
      try {
        this.#projects.applyCommand(
          projectId,
          {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            envelope: {
              id: `ai-${item.id}`,
              idempotencyKey: `ai-${item.id}`,
              expectedRevision: current.revision,
              actor: "ai",
              command: rebased.command,
            },
          },
          `ai-${item.id}`,
          (next) => {
            // Same transaction as the edit: the item is applied exactly when its edit is.
            state = {
              ...state,
              revision: next.revision,
              variantHash: variantFingerprint(next, state.variantId),
              removed:
                rebased.removal === null
                  ? state.removed
                  : mergeRemoved(state.removed, rebased.removal),
            };
            const updated = setItem(plan, item.id, "applied");
            plan = this.#writePlan(plan, state, { items: updated.items, status: settle(updated) });
          },
        );
        record(item.id, "applied", null);
      } catch (error) {
        if (!(error instanceof ServiceError) || error.status >= 500) throw error;
        plan = this.#markStale(plan, state, item.id);
        record(item.id, "stale", "The timeline no longer accepts this change.");
      }
    }
    return { plan, results, revision: this.#projects.loadProject(projectId).revision };
  }

  /** Marks one item stale and updates the plan status. */
  #markStale(plan: EditPlanV1, state: PlanState, itemId: string): EditPlanV1 {
    const items = plan.items.map((item) =>
      item.id === itemId ? { ...item, decision: "stale" as const } : item,
    );
    const pending = items.some((item) => item.decision === "pending");
    const applied = items.some((item) => item.decision === "applied");
    const status: EditPlanV1["status"] = pending
      ? applied
        ? "partially_applied"
        : "ready"
      : applied
        ? "applied"
        : "cancelled";
    return this.#transaction(() => this.#writePlan(plan, state, { items, status }));
  }

  /**
   * Pending items of a plan whose Timeline was changed some other way (an edit, undo, or
   * redo) become stale, since their positions no longer mean what they did.
   */
  #refreshStale(row: AiPlanRow, snapshot: ProjectSnapshotV1): EditPlanV1 {
    const plan = this.#parsePlan(row);
    if (!plan.items.some((item) => item.decision === "pending")) return plan;
    const state = this.#parseState(row);
    if (variantFingerprint(snapshot, state.variantId) === state.variantHash) return plan;
    const items = plan.items.map((item) =>
      item.decision === "pending" ? { ...item, decision: "stale" as const } : item,
    );
    const applied = items.some((item) => item.decision === "applied");
    return this.#transaction(() =>
      this.#writePlan(plan, state, { items, status: applied ? "applied" : "cancelled" }),
    );
  }

  // Planning -------------------------------------------------------------------------

  #launch(
    plan: EditPlanV1,
    state: PlanState,
    provider: AiPlanningProvider,
    snapshot: ProjectSnapshotV1,
    built: ReturnType<typeof buildPlanningContext>,
  ): void {
    const controller = new AbortController();
    const done = this.#plan(plan, state, provider, snapshot, built, controller.signal)
      .catch((error: unknown) => {
        this.#logger?.error("An AI plan failed unexpectedly", {
          errorName: error instanceof Error ? error.name : "unknown",
        });
      })
      .finally(() => this.#running.delete(plan.id));
    this.#running.set(plan.id, { controller, done });
  }

  async #plan(
    plan: EditPlanV1,
    state: PlanState,
    provider: AiPlanningProvider,
    snapshot: ProjectSnapshotV1,
    built: ReturnType<typeof buildPlanningContext>,
    signal: AbortSignal,
  ): Promise<void> {
    let answer: Awaited<ReturnType<AiPlanningProvider["propose"]>>;
    try {
      const limited = AbortSignal.any([signal, AbortSignal.timeout(this.#timeoutMs)]);
      answer = await abortable(
        provider.propose({
          instruction: plan.request,
          context: built.context,
          operations: DRAFT_OPERATIONS,
          signal: limited,
        }),
        limited,
      );
    } catch (error) {
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      const code = this.#closing
        ? AI_PLAN_ERROR_CODES.interrupted
        : timedOut
          ? AI_PLAN_ERROR_CODES.providerTimeout
          : AI_PLAN_ERROR_CODES.providerFailed;
      // Provider error text is never shown or stored.
      const message = this.#closing
        ? "OpenCut closed before the plan was ready. Nothing was changed."
        : timedOut
          ? "The AI service did not answer in time. Nothing was changed."
          : "The AI service could not make a plan. Nothing was changed.";
      this.#transaction(() =>
        this.#writePlan(plan, state, { status: "failed", error: { code, message } }),
      );
      return;
    }

    const metadata = {
      provider: provider.info.id,
      model: shortText(answer.model),
      requestId: shortText(answer.requestId),
      details: {},
    };
    let compiled: ReturnType<typeof compileDraft>;
    try {
      compiled = compileDraft(answer.draft, {
        snapshot,
        context: built,
        createClipId: () => `ai-${this.#createId()}`,
      });
    } catch (error) {
      const failure =
        error instanceof AiPlanningError
          ? error
          : new AiPlanningError(
              AI_PLAN_ERROR_CODES.invalidOutput,
              "The AI service returned an answer OpenCut could not use.",
            );
      this.#transaction(() =>
        this.#writePlan(plan, state, {
          status: "failed",
          error: { code: failure.code, message: `${failure.message} Nothing was changed.` },
          providerMetadata: metadata,
        }),
      );
      return;
    }

    const operations: Record<string, DraftItem> = {};
    const items = compiled.items.map((item, index) => {
      const id = `${plan.id}-item-${String(index + 1)}`;
      operations[id] = item.operation;
      return {
        id,
        summary: item.summary,
        reason: item.reason,
        affectedRange: item.affectedRange,
        command: item.command,
        preconditionRevision: plan.baseRevision,
        decision: "pending" as const,
      };
    });
    this.#transaction(() =>
      this.#writePlan(
        plan,
        { ...state, operations },
        {
          status: "ready",
          items,
          omittedItems: [...compiled.omitted],
          suggestions: [...compiled.suggestions],
          providerMetadata: metadata,
        },
      ),
    );
  }

  // Persistence ----------------------------------------------------------------------

  #writePlan(plan: EditPlanV1, state: PlanState, changes: Partial<EditPlanV1>): EditPlanV1 {
    const next = EditPlanV1Schema.parse({ ...plan, ...changes, updatedAt: this.#timestamp() });
    this.#repository.updatePlan(this.#row(next, state));
    this.#appendEvent(next);
    return next;
  }

  #row(plan: EditPlanV1, state: PlanState): AiPlanRow {
    return {
      planId: plan.id,
      projectId: plan.projectId,
      status: plan.status,
      planJson: JSON.stringify(plan),
      stateJson: JSON.stringify(state),
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
    };
  }

  #requireRow(projectId: string, planId: string): AiPlanRow {
    const row = this.#repository.getPlan(projectId, planId);
    if (row === undefined)
      throw new ServiceError(
        404,
        AI_SERVICE_ERROR_CODES.planNotFound,
        "The Edit Plan does not exist.",
      );
    return row;
  }

  #parsePlan(row: AiPlanRow): EditPlanV1 {
    return EditPlanV1Schema.parse(JSON.parse(row.planJson));
  }

  #parseState(row: AiPlanRow): PlanState {
    return JSON.parse(row.stateJson) as PlanState;
  }

  #appendEvent(plan: EditPlanV1): void {
    appendProjectEvents(this.#outbox, this.#createId, plan.projectId, plan.updatedAt, [
      { type: "ai.plan_changed", payload: plan },
    ]);
  }

  #transaction<T>(work: () => T): T {
    const result = runInTransaction(this.#storage.database, work);
    this.#publisher.drain();
    return result;
  }

  #normalizeSelection(snapshot: ProjectSnapshotV1, ranges: readonly TimeRange[]): TimeRange[] {
    const durationUs = snapshot.variants[snapshot.activeVariantId]?.durationUs ?? 0;
    const normalized = normalizeRanges(ranges, durationUs);
    if (ranges.length > 0 && normalized.length === 0) {
      throw new ServiceError(
        422,
        SERVICE_ERROR_CODES.invalidRequest,
        "The selected ranges are outside the timeline.",
      );
    }
    return normalized;
  }

  #isFirstTransfer(projectId: string, providerId: string): boolean {
    return (
      this.#providers.get(providerId)?.info.location === "remote" &&
      !this.#repository.hasTransferred(projectId, providerId)
    );
  }

  #requireProvider(providerId: string): AiPlanningProvider {
    const provider = this.#providers.get(providerId);
    if (provider === undefined)
      throw new ServiceError(
        422,
        AI_SERVICE_ERROR_CODES.providerUnknown,
        "That AI service is not configured.",
      );
    return provider;
  }

  #timestamp(): string {
    return this.#now().toISOString();
  }
}
