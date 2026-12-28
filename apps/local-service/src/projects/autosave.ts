import { randomUUID } from "node:crypto";

import type { ProjectSnapshotV1 } from "@opencut/contracts";
import type { ProjectStoreDatabase } from "@opencut/project-store/database";
import { OutboxRepository } from "@opencut/project-store/repository";
import { CURRENT_PROJECT_SCHEMA_VERSION } from "@opencut/project-store/schema-version";
import type { ProjectSnapshotStore } from "@opencut/project-store/snapshots";
import { runInTransaction } from "@opencut/project-store/transaction";

import { SERVICE_ERROR_CODES, isServiceError } from "../errors.js";
import type { LocalServiceLogger } from "../server.js";
import type { OutboxPublisher } from "./event-publisher.js";
import { appendProjectEvents } from "./project-events.js";
import { snapshotFailureCode, writeProjectSnapshotFile } from "./project-snapshots.js";

/** Timer functions used for inactivity and retry delays. FakeClock satisfies this shape. */
export interface AutosaveTimers {
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
}

/** Real timers that do not keep the process alive; shutdown flushes pending autosaves. */
export const systemAutosaveTimers: AutosaveTimers = {
  setTimeout: (callback, delayMs) => setTimeout(callback, delayMs).unref(),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type AutosaveStatus = "pending" | "saving" | "saved" | "failed";

export interface AutosaveServiceOptions {
  readonly storage: ProjectStoreDatabase;
  readonly publisher: OutboxPublisher;
  readonly snapshots: ProjectSnapshotStore;
  /** Returns the validated current Project state or throws a ServiceError. */
  readonly readHead: (projectId: string) => ProjectSnapshotV1;
  readonly timers?: AutosaveTimers;
  readonly now?: () => Date;
  readonly createId?: () => string;
  readonly logger?: LocalServiceLogger;
  /** Autosaves kept per project, besides explicit saves and the newest valid snapshot. */
  readonly retainAutosaves?: number;
  /** Delays before retrying failed writes. The last delay repeats until a write succeeds. */
  readonly retryDelaysMs?: readonly number[];
}

export const DEFAULT_RETAINED_AUTOSAVES = 10;
export const DEFAULT_AUTOSAVE_RETRY_DELAYS_MS: readonly number[] = [1_000, 5_000, 15_000, 60_000];

interface ProjectAutosaveState {
  status: AutosaveStatus;
  /** Inactivity or retry timer. */
  timer: unknown;
  /** Write currently running for this project. */
  inFlight: Promise<void> | null;
  /** The timer fired while a write was running; run again when it finishes. */
  rerun: boolean;
  consecutiveFailures: number;
}

/**
 * Writes an Autosave Snapshot once a project has gone `autosaveInactivityMs` without a
 * persistent change. Every change restarts the countdown. Status changes are published as
 * `project.autosave_changed` events through the outbox.
 *
 * Commands commit before autosave runs, so the command log stays authoritative: a failed
 * snapshot write changes no Project state, is reported with a `failed` event, and is
 * retried with backoff until it succeeds or a newer change restarts the countdown.
 */
export class AutosaveService {
  readonly #storage: ProjectStoreDatabase;
  readonly #outbox: OutboxRepository;
  readonly #publisher: OutboxPublisher;
  readonly #snapshots: ProjectSnapshotStore;
  readonly #readHead: (projectId: string) => ProjectSnapshotV1;
  readonly #timers: AutosaveTimers;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #logger: LocalServiceLogger | undefined;
  readonly #retainAutosaves: number;
  readonly #retryDelaysMs: readonly number[];
  readonly #projects = new Map<string, ProjectAutosaveState>();
  #closed = false;

  public constructor(options: AutosaveServiceOptions) {
    this.#storage = options.storage;
    this.#outbox = new OutboxRepository(options.storage.database);
    this.#publisher = options.publisher;
    this.#snapshots = options.snapshots;
    this.#readHead = options.readHead;
    this.#timers = options.timers ?? systemAutosaveTimers;
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
    this.#logger = options.logger;
    this.#retainAutosaves = options.retainAutosaves ?? DEFAULT_RETAINED_AUTOSAVES;
    this.#retryDelaysMs = options.retryDelaysMs ?? DEFAULT_AUTOSAVE_RETRY_DELAYS_MS;
    if (!Number.isSafeInteger(this.#retainAutosaves) || this.#retainAutosaves < 1) {
      throw new RangeError("retainAutosaves must be an integer of at least 1.");
    }
    if (
      this.#retryDelaysMs.length === 0 ||
      this.#retryDelaysMs.some((delay) => !Number.isFinite(delay) || delay < 0)
    ) {
      throw new RangeError("retryDelaysMs must contain at least one non-negative delay.");
    }
  }

  /** Current autosave status of a project, or undefined when it has no autosave activity. */
  public statusOf(projectId: string): AutosaveStatus | undefined {
    return this.#projects.get(projectId)?.status;
  }

  /**
   * Records that a committed change altered persistent Project state. Must be called after
   * the change's transaction commits. Restarts the inactivity countdown.
   */
  public notifyChanged(projectId: string, inactivityMs: number): void {
    if (this.#closed) return;
    const state = this.#stateFor(projectId);
    this.#clearTimer(state);
    state.timer = this.#timers.setTimeout(() => this.#onTimer(projectId), inactivityMs);
    if (state.status !== "pending") {
      this.#setStatus(projectId, state, "pending");
    }
  }

  /** Runs every scheduled autosave now and waits for all writes to finish. */
  public async flush(): Promise<void> {
    for (const [projectId, state] of this.#projects) {
      if (state.timer !== null) {
        this.#clearTimer(state);
        this.#start(projectId, state);
      }
    }
    await this.whenIdle();
  }

  /** Resolves once no autosave write is running. */
  public async whenIdle(): Promise<void> {
    for (;;) {
      const running = [...this.#projects.values()]
        .map((state) => state.inFlight)
        .filter((promise): promise is Promise<void> => promise !== null);
      if (running.length === 0) return;
      await Promise.all(running);
    }
  }

  /**
   * Flushes pending autosaves, then stops scheduling. Call before the database closes.
   * Pending retries of failed writes are attempted once more.
   */
  public async close(): Promise<void> {
    if (this.#closed) {
      await this.whenIdle();
      return;
    }
    await this.flush();
    this.#closed = true;
    for (const state of this.#projects.values()) this.#clearTimer(state);
    await this.whenIdle();
  }

  #stateFor(projectId: string): ProjectAutosaveState {
    let state = this.#projects.get(projectId);
    if (state === undefined) {
      state = {
        status: "saved",
        timer: null,
        inFlight: null,
        rerun: false,
        consecutiveFailures: 0,
      };
      this.#projects.set(projectId, state);
    }
    return state;
  }

  #clearTimer(state: ProjectAutosaveState): void {
    if (state.timer !== null) {
      this.#timers.clearTimer(state.timer);
      state.timer = null;
    }
  }

  #onTimer(projectId: string): void {
    const state = this.#projects.get(projectId);
    if (state === undefined || this.#closed) return;
    state.timer = null;
    this.#start(projectId, state);
  }

  #start(projectId: string, state: ProjectAutosaveState): void {
    if (state.inFlight !== null) {
      state.rerun = true;
      return;
    }
    state.inFlight = this.#run(projectId, state)
      .catch((error: unknown) => {
        this.#logger?.error("Autosave stopped unexpectedly", {
          errorName: error instanceof Error ? error.name : "unknown",
        });
      })
      .finally(() => {
        state.inFlight = null;
        if (state.rerun) {
          state.rerun = false;
          if (state.timer === null) this.#start(projectId, state);
        }
      });
  }

  async #run(projectId: string, state: ProjectAutosaveState): Promise<void> {
    if (!this.#storage.database.isOpen) return;
    this.#setStatus(projectId, state, "saving");

    let head: ProjectSnapshotV1;
    try {
      head = this.#readHead(projectId);
    } catch (error) {
      if (isServiceError(error) && error.code === SERVICE_ERROR_CODES.projectNotFound) {
        this.#clearTimer(state);
        this.#projects.delete(projectId);
        return;
      }
      this.#handleFailure(projectId, state, error);
      return;
    }

    try {
      // An explicit save or an earlier autosave may already cover this revision.
      const existing = this.#snapshots.repository.findLatestForRevision(projectId, head.revision);
      if (existing !== undefined) {
        state.consecutiveFailures = 0;
        this.#setStatus(projectId, state, "saved", existing.snapshotId);
      } else {
        const createdAt = this.#now().toISOString();
        const record = await writeProjectSnapshotFile(
          this.#snapshots,
          head,
          "autosave",
          this.#createId(),
          createdAt,
        );
        try {
          runInTransaction(this.#storage.database, () => {
            this.#snapshots.record(record);
            appendProjectEvents(this.#outbox, this.#createId, projectId, createdAt, [
              this.#statusEvent("saved", record.snapshotId, null),
            ]);
          });
        } catch (error) {
          await this.#snapshots.discardFile(record).catch(() => undefined);
          throw error;
        }
        state.status = "saved";
        state.consecutiveFailures = 0;
        this.#publisher.drain();
        await this.#prune(projectId);
      }
    } catch (error) {
      this.#handleFailure(projectId, state, error);
      return;
    }

    if (state.timer !== null) {
      // A change arrived while this write ran; its countdown is already scheduled.
      this.#setStatus(projectId, state, "pending");
    }
  }

  async #prune(projectId: string): Promise<void> {
    try {
      await this.#snapshots.pruneSnapshots(projectId, {
        retainAutosaves: this.#retainAutosaves,
        supportedSchemaVersion: CURRENT_PROJECT_SCHEMA_VERSION,
      });
    } catch (error) {
      // Retention runs again after the next autosave; a failure here loses no data.
      this.#logger?.warn("Autosave snapshot retention failed", {
        errorName: error instanceof Error ? error.name : "unknown",
        errorCode: snapshotFailureCode(error),
      });
    }
  }

  #handleFailure(projectId: string, state: ProjectAutosaveState, error: unknown): void {
    const failureCode = snapshotFailureCode(error);
    state.consecutiveFailures += 1;
    this.#logger?.warn("Autosave failed", {
      errorName: error instanceof Error ? error.name : "unknown",
      errorCode: failureCode,
      consecutiveFailures: state.consecutiveFailures,
    });
    this.#setStatus(projectId, state, "failed", null, failureCode);

    if (state.timer === null && !this.#closed) {
      const index = Math.min(state.consecutiveFailures, this.#retryDelaysMs.length) - 1;
      const delay = this.#retryDelaysMs[index] ?? 0;
      state.timer = this.#timers.setTimeout(() => this.#onTimer(projectId), delay);
    }
  }

  #statusEvent(status: AutosaveStatus, snapshotId: string | null, failureCode: string | null) {
    return {
      type: "project.autosave_changed" as const,
      payload: { status, snapshotId, failureCode },
    };
  }

  #setStatus(
    projectId: string,
    state: ProjectAutosaveState,
    status: AutosaveStatus,
    snapshotId: string | null = null,
    failureCode: string | null = null,
  ): void {
    state.status = status;
    if (!this.#storage.database.isOpen) return;
    try {
      const occurredAt = this.#now().toISOString();
      runInTransaction(this.#storage.database, () => {
        appendProjectEvents(this.#outbox, this.#createId, projectId, occurredAt, [
          this.#statusEvent(status, snapshotId, failureCode),
        ]);
      });
      this.#publisher.drain();
    } catch (error) {
      // Status events are notifications; a failure to publish one must not stop autosave.
      this.#logger?.warn("Autosave status event could not be published", {
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
  }
}
