import { createHash, randomUUID } from "node:crypto";

import {
  ProjectSnapshotV1Schema,
  type ProjectSnapshotV1,
  type RecoveryDecisionRequestV1,
} from "@opencut/contracts";
import type { ProjectStoreDatabase } from "@opencut/project-store/database";
import {
  OutboxRepository,
  ProjectRepository,
  StaleProjectHeadError,
  type ProjectHeadRecord,
  type SnapshotRecord,
} from "@opencut/project-store/repository";
import { CURRENT_PROJECT_SCHEMA_VERSION } from "@opencut/project-store/schema-version";
import type { AtomicWriteFileSystem, ProjectSnapshotStore } from "@opencut/project-store/snapshots";
import { runInTransaction } from "@opencut/project-store/transaction";
import { validateProject, type EditHistoryState } from "@opencut/timeline-core";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import type { LocalServiceLogger } from "../server.js";
import { projectDataInvalid } from "../projects/domain-errors.js";
import type { OutboxPublisher } from "../projects/event-publisher.js";
import { appendProjectEvents, type PendingEvent } from "../projects/project-events.js";
import { snapshotWriteError, writeProjectSnapshotFile } from "../projects/project-snapshots.js";
import {
  parseCheckpoint,
  rebuildCheckpoints,
  replayCommands,
  toCheckpoint,
  type ReplayStopReason,
} from "./command-replay.js";
import {
  readPreviousSession,
  SessionMarkerWriter,
  type PreviousSessionOutcome,
} from "./session-marker.js";
import { selectNewestValidSnapshot, type SkippedSnapshotReason } from "./snapshot-selection.js";

/*
 * Crash recovery.
 *
 * The SQLite command log and project head commit in one transaction, so after an
 * unexpected exit the database normally already holds every committed edit. Snapshot
 * files are the second copy. Recovery therefore means two different things:
 *
 * - `review`: the head validates and matches the newest log revision. No replay is
 *   needed. The Creator is told what was recovered and which autosaves were unreadable;
 *   accepting writes a fresh snapshot of the recovered state, dismissing changes nothing.
 * - `restore`: the head (or its undo checkpoints) cannot be used. The newest valid
 *   snapshot, or the project's starting state when no snapshot validates, is the base;
 *   valid log entries after it are replayed with timeline-core. Nothing is written until
 *   the Creator accepts. Undo checkpoints are rebuilt from the base's Edit History; when
 *   that is impossible the undo stack restarts at the recovered state.
 *
 * Offers are made only when the previous session ended unexpectedly (or an earlier offer
 * is still unanswered) and the project has something to report: unsaved edits, unreadable
 * snapshots, or an unusable head.
 */

export const RECOVERY_ERROR_CODES = {
  offerNotFound: "RECOVERY_OFFER_NOT_FOUND",
  notAvailable: "RECOVERY_NOT_AVAILABLE",
  offerStale: "RECOVERY_OFFER_STALE",
} as const;

export type RecoveryOfferKind = "review" | "restore";
export type RecoveryBaseSource = "database" | "autosave" | "explicit" | "project_start" | "none";

export interface RecoverySnapshotSummary {
  readonly snapshotId: string;
  readonly kind: SnapshotRecord["kind"];
  readonly revision: number;
  readonly createdAt: string;
}

export interface UnreadableSnapshotSummary {
  readonly snapshotId: string;
  readonly kind: SnapshotRecord["kind"];
  readonly revision: number;
  readonly reason: SkippedSnapshotReason;
}

export interface RecoveryOffer {
  readonly projectId: string;
  readonly projectName: string;
  readonly kind: RecoveryOfferKind;
  /** Latest revision in the command log. */
  readonly committedRevision: number;
  /** Revision of the state that accepting keeps or restores; null when none can be. */
  readonly recoveredRevision: number | null;
  readonly savedRevision: number | null;
  /** Where the recovered state starts. */
  readonly baseSource: RecoveryBaseSource;
  /** Newest snapshot that validated, if any. */
  readonly snapshot: RecoverySnapshotSummary | null;
  /** Log entries after the base that are part of the recovered state. */
  readonly editsAfterSnapshot: number;
  /** Snapshots newer than `snapshot` that could not be used, newest first. */
  readonly unreadableSnapshots: readonly UnreadableSnapshotSummary[];
  /** Committed revisions that could not be replayed and are not in the recovered state. */
  readonly lostRevisions: { readonly fromRevision: number; readonly toRevision: number } | null;
  readonly undoHistory: "full" | "limited";
  readonly canAccept: boolean;
  /** Plain-language summary for the Creator. */
  readonly message: string;
  readonly detectedAt: string;
}

export type RecoveryScanStatus = "scanning" | "ready" | "failed";

export interface RecoveryStateBody {
  readonly status: RecoveryScanStatus;
  readonly previousSession: PreviousSessionOutcome | null;
  readonly offers: readonly RecoveryOffer[];
}

export interface RecoveryDecisionBody {
  readonly projectId: string;
  readonly decision: "accepted" | "dismissed";
  /** Project revision after the decision. */
  readonly revision: number | null;
  readonly message: string;
}

export interface RecoveryMutationResult {
  readonly status: number;
  readonly body: RecoveryDecisionBody;
  readonly replayed: boolean;
}

export interface RecoveryServiceOptions {
  readonly storage: ProjectStoreDatabase;
  readonly publisher: OutboxPublisher;
  readonly snapshots: ProjectSnapshotStore;
  readonly logger?: LocalServiceLogger;
  readonly now?: () => Date;
  readonly createId?: () => string;
  /** File operations for the session marker. Tests substitute failing implementations. */
  readonly markerFs?: AtomicWriteFileSystem;
}

interface PendingRestore {
  /** Head revision column when the offer was made; the restore is a compare-and-set. */
  readonly storedHeadRevision: number;
  readonly state: EditHistoryState;
  readonly finalRevision: number;
}

interface OfferEntry {
  readonly offer: RecoveryOffer;
  readonly restore: PendingRestore | null;
}

const ALL_PREVIEW_TARGETS = ["composition", "audio", "captions", "layout"];

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${String(count)} ${count === 1 ? singular : pluralForm}`;
}

function describeBase(source: RecoveryBaseSource, revision: number): string {
  switch (source) {
    case "autosave":
      return `the autosave from revision ${String(revision)}`;
    case "explicit":
      return `the saved copy from revision ${String(revision)}`;
    case "project_start":
      return "the project's starting state";
    default:
      return "the edit log";
  }
}

function parseHead(projectId: string, head: ProjectHeadRecord): ProjectSnapshotV1 | null {
  try {
    const parsed = ProjectSnapshotV1Schema.safeParse(JSON.parse(head.snapshotJson));
    if (
      !parsed.success ||
      parsed.data.projectId !== projectId ||
      parsed.data.revision !== head.revision ||
      parsed.data.schemaVersion !== CURRENT_PROJECT_SCHEMA_VERSION ||
      !validateProject(parsed.data).success
    ) {
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

function checkpointsUsable(head: ProjectSnapshotV1, checkpoints: readonly string[]): boolean {
  if (checkpoints.length !== head.history.entries.length + 1) return false;
  return checkpoints.every((json) => {
    try {
      JSON.parse(json);
      return true;
    } catch {
      return false;
    }
  });
}

function fingerprintOf(projectId: string, body: RecoveryDecisionRequestV1): string {
  return createHash("sha256")
    .update(JSON.stringify({ operation: "recovery_decision", projectId, body }))
    .digest("hex");
}

export class RecoveryService {
  readonly #storage: ProjectStoreDatabase;
  readonly #projects: ProjectRepository;
  readonly #outbox: OutboxRepository;
  readonly #publisher: OutboxPublisher;
  readonly #snapshots: ProjectSnapshotStore;
  readonly #logger: LocalServiceLogger | undefined;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #marker: SessionMarkerWriter;
  readonly #offers = new Map<string, OfferEntry>();
  /** Serializes decisions so two requests cannot act on the same offer at once. */
  #decisionQueue: Promise<unknown> = Promise.resolve();
  #status: RecoveryScanStatus = "scanning";
  #previousSession: PreviousSessionOutcome | null = null;
  #ready: Promise<void> | null = null;
  #closed = false;

  public constructor(options: RecoveryServiceOptions) {
    this.#storage = options.storage;
    this.#projects = new ProjectRepository(options.storage.database);
    this.#outbox = new OutboxRepository(options.storage.database);
    this.#publisher = options.publisher;
    this.#snapshots = options.snapshots;
    this.#logger = options.logger;
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
    this.#marker = new SessionMarkerWriter({
      dataRoot: options.storage.paths.dataRoot,
      sessionId: this.#createId(),
      now: this.#now,
      ...(options.markerFs === undefined ? {} : { fs: options.markerFs }),
    });
  }

  /**
   * Reads the previous session's marker, records this session as active, and analyzes
   * projects that may need recovery. Resolves when analysis is complete; never rejects.
   */
  public start(): Promise<void> {
    this.#ready ??= this.#start();
    return this.#ready;
  }

  public getState(): RecoveryStateBody {
    return {
      status: this.#status,
      previousSession: this.#previousSession,
      // A Project moved to the trash after its offer was made is not offered.
      offers: [...this.#offers.values()]
        .map((entry) => entry.offer)
        .filter((offer) => !this.#isTrashed(offer.projectId))
        .sort((left, right) => left.projectName.localeCompare(right.projectName)),
    };
  }

  /** Accepts or dismisses one project's offer. Retries with the same key replay the response. */
  public async decide(
    projectId: string,
    body: RecoveryDecisionRequestV1,
  ): Promise<RecoveryMutationResult> {
    await this.start();
    const run = () => this.#decide(projectId, body);
    const result = this.#decisionQueue.then(run, run);
    this.#decisionQueue = result.catch(() => undefined);
    return result;
  }

  /**
   * Records a graceful exit in the session marker. Register so it runs after autosaves
   * are flushed and before the database closes.
   */
  public async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    await this.start();
    await this.#decisionQueue;
    try {
      await this.#marker.markClean();
    } catch (error) {
      this.#logger?.error("The clean-shutdown marker could not be written", {
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  async #start(): Promise<void> {
    try {
      const previous = await readPreviousSession(this.#storage.paths.dataRoot);
      this.#previousSession = previous.outcome;
      // Keep earlier unanswered offers until this launch has re-examined them.
      await this.#marker.start(previous.pendingRecoveryProjectIds);

      const candidates =
        previous.outcome === "unclean"
          ? this.#projects.listProjects()
          : this.#projects
              .listProjects()
              .filter((project) => previous.pendingRecoveryProjectIds.includes(project.projectId));

      for (const project of candidates) {
        try {
          const entry = await this.#analyze(project.projectId, project.name);
          if (entry !== null) this.#offers.set(project.projectId, entry);
        } catch (error) {
          this.#logger?.error("Recovery analysis failed for a project", {
            errorName: error instanceof Error ? error.name : "unknown",
          });
        }
      }

      this.#publishOffers();
      await this.#marker.setPendingRecovery([...this.#offers.keys()]);
      this.#status = "ready";
      if (this.#offers.size > 0) {
        this.#logger?.info("Recovery offers are available", { projects: this.#offers.size });
      }
    } catch (error) {
      this.#status = "failed";
      this.#logger?.error("Recovery startup failed", {
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  async #analyze(projectId: string, projectName: string): Promise<OfferEntry | null> {
    const head = this.#projects.getProjectHead(projectId);
    if (head === undefined) return null;
    const log = this.#projects.listCommands(projectId);
    const committedRevision = log.at(-1)?.revision ?? head.revision;
    const headSnapshot = parseHead(projectId, head);
    const checkpoints = this.#projects.listHistoryCheckpoints(projectId);
    const selection = await selectNewestValidSnapshot(this.#snapshots, projectId, {
      maxRevision: Math.max(committedRevision, head.revision),
    });
    const selected = selection.selected;
    const unreadableSnapshots = selection.skipped.map(({ record, reason }) => ({
      snapshotId: record.snapshotId,
      kind: record.kind,
      revision: record.revision,
      reason,
    }));
    const snapshotSummary =
      selected === null
        ? null
        : {
            snapshotId: selected.record.snapshotId,
            kind: selected.record.kind,
            revision: selected.record.revision,
            createdAt: selected.record.createdAt,
          };
    const detectedAt = this.#now().toISOString();

    const intact =
      headSnapshot !== null &&
      head.revision === committedRevision &&
      checkpointsUsable(headSnapshot, checkpoints);

    if (intact) {
      // A project never edited since creation (revision 0) has nothing unsaved.
      const unsaved = head.revision !== (head.savedRevision ?? 0);
      if (!unsaved && unreadableSnapshots.length === 0) return null;
      const baseRevision = selected?.record.revision ?? 0;
      const editsAfterSnapshot = log.filter(
        (record) => record.revision > baseRevision && record.operation !== "create",
      ).length;
      let message = `OpenCut closed unexpectedly. ${projectName} kept every committed edit, up to revision ${String(head.revision)}.`;
      if (selected !== null) {
        message += ` The newest readable ${selected.record.kind === "autosave" ? "autosave" : "saved copy"} is from revision ${String(selected.record.revision)}`;
        message +=
          editsAfterSnapshot === 0
            ? "."
            : `; ${plural(editsAfterSnapshot, "later edit was", "later edits were")} recovered from the edit log.`;
      } else {
        message +=
          " No readable autosave was found, so the edits were recovered from the edit log.";
      }
      if (unreadableSnapshots.length > 0) {
        message += ` ${plural(unreadableSnapshots.length, "newer autosave", "newer autosaves")} could not be read and ${unreadableSnapshots.length === 1 ? "was" : "were"} skipped; your edits are still complete.`;
      }
      return {
        offer: {
          projectId,
          projectName,
          kind: "review",
          committedRevision,
          recoveredRevision: head.revision,
          savedRevision: head.savedRevision,
          baseSource: selected === null ? "database" : selected.record.kind,
          snapshot: snapshotSummary,
          editsAfterSnapshot,
          unreadableSnapshots,
          lostRevisions: null,
          undoHistory: "full",
          canAccept: true,
          message,
          detectedAt,
        },
        restore: null,
      };
    }

    // The head cannot be used: rebuild from the newest valid snapshot and the log.
    const startingCheckpoint = parseCheckpoint(checkpoints[0]);
    const startingState =
      startingCheckpoint !== null &&
      startingCheckpoint.projectId === projectId &&
      startingCheckpoint.revision === 0
        ? startingCheckpoint
        : null;
    const base = selected?.snapshot ?? startingState;
    const baseSource: RecoveryBaseSource =
      selected !== null ? selected.record.kind : startingState !== null ? "project_start" : "none";

    if (base === null) {
      return {
        offer: {
          projectId,
          projectName,
          kind: "restore",
          committedRevision,
          recoveredRevision: null,
          savedRevision: head.savedRevision,
          baseSource,
          snapshot: null,
          editsAfterSnapshot: 0,
          unreadableSnapshots,
          lostRevisions: null,
          undoHistory: "limited",
          canAccept: false,
          message: `OpenCut closed unexpectedly and ${projectName} could not be read. No readable autosave or saved copy was found, so it cannot be restored automatically. The project files were left unchanged.`,
          detectedAt,
        },
        restore: null,
      };
    }

    const rebuilt = rebuildCheckpoints(base, startingState);
    const replay = replayCommands(rebuilt.state, log, { cursorOffset: rebuilt.cursorOffset });
    const recoveredRevision = replay.state.snapshot.revision;
    const finalRevision = Math.max(recoveredRevision, committedRevision, head.revision);
    const lostRevisions =
      replay.stoppedAt === null
        ? null
        : { fromRevision: replay.stoppedAt.revision, toRevision: committedRevision };

    let message = `OpenCut closed unexpectedly and the current copy of ${projectName} could not be read. It can be restored to revision ${String(recoveredRevision)} from ${describeBase(baseSource, base.revision)}`;
    message +=
      replay.replayedCount === 0
        ? "."
        : ` plus ${plural(replay.replayedCount, "edit")} from the edit log.`;
    if (unreadableSnapshots.length > 0) {
      message += ` ${plural(unreadableSnapshots.length, "newer autosave", "newer autosaves")} could not be read, so revision ${String(base.revision)} is the last valid saved state.`;
    }
    if (lostRevisions !== null) {
      message += ` ${describeStop(replay.stoppedAt?.reason)} Edits from revision ${String(lostRevisions.fromRevision)} to ${String(lostRevisions.toRevision)} will not be included.`;
    }
    if (rebuilt.undoHistory === "limited") {
      message += ` Edits made before revision ${String(base.revision)} can no longer be undone.`;
    }

    return {
      offer: {
        projectId,
        projectName,
        kind: "restore",
        committedRevision,
        recoveredRevision,
        savedRevision: head.savedRevision,
        baseSource,
        snapshot: snapshotSummary,
        editsAfterSnapshot: replay.replayedCount,
        unreadableSnapshots,
        lostRevisions,
        undoHistory: rebuilt.undoHistory,
        canAccept: true,
        message,
        detectedAt,
      },
      restore: { storedHeadRevision: head.revision, state: replay.state, finalRevision },
    };
  }

  #isTrashed(projectId: string): boolean {
    return this.#projects.getTrashedProjectHead(projectId) !== undefined;
  }

  #publishOffers(): void {
    if (this.#offers.size === 0) return;
    runInTransaction(this.#storage.database, () => {
      for (const { offer } of this.#offers.values()) {
        this.#appendEvents(offer.projectId, offer.detectedAt, [
          this.#recoveryEvent("offered", offer.kind, offer.recoveredRevision),
        ]);
      }
    });
    this.#publisher.drain();
  }

  async #decide(
    projectId: string,
    body: RecoveryDecisionRequestV1,
  ): Promise<RecoveryMutationResult> {
    const scope = `recovery:${projectId}`;
    const fingerprint = fingerprintOf(projectId, body);
    const replay = this.#findReplay(scope, body.idempotencyKey, fingerprint);
    if (replay !== undefined) return replay;

    const entry = this.#offers.get(projectId);
    if (entry === undefined || this.#isTrashed(projectId)) {
      throw new ServiceError(
        404,
        RECOVERY_ERROR_CODES.offerNotFound,
        "There is no recovery offer for this project.",
      );
    }
    const { offer } = entry;
    const occurredAt = this.#now().toISOString();

    let result: RecoveryMutationResult;
    if (body.decision === "dismiss") {
      const head = this.#projects.getProjectHead(projectId);
      const responseBody: RecoveryDecisionBody = {
        projectId,
        decision: "dismissed",
        revision: head?.revision ?? null,
        message:
          offer.kind === "restore"
            ? `Recovery for ${offer.projectName} was dismissed. The project was left unchanged and still cannot be opened.`
            : `Recovery for ${offer.projectName} was dismissed. The project keeps its current edits.`,
      };
      result = this.#commit(scope, body.idempotencyKey, fingerprint, responseBody, () => {
        this.#appendEvents(projectId, occurredAt, [
          this.#recoveryEvent("dismissed", offer.kind, responseBody.revision),
        ]);
      });
    } else if (!offer.canAccept) {
      throw new ServiceError(
        409,
        RECOVERY_ERROR_CODES.notAvailable,
        `${offer.projectName} cannot be restored automatically because no readable snapshot was found.`,
      );
    } else if (entry.restore === null) {
      result = await this.#acceptReview(scope, body.idempotencyKey, fingerprint, offer, occurredAt);
    } else {
      result = await this.#acceptRestore(
        scope,
        body.idempotencyKey,
        fingerprint,
        offer,
        entry.restore,
        occurredAt,
      );
    }

    if (!result.replayed) {
      this.#offers.delete(projectId);
      this.#publisher.drain();
      await this.#marker.setPendingRecovery([...this.#offers.keys()]).catch((error: unknown) => {
        this.#logger?.warn("The session marker could not be updated", {
          errorName: error instanceof Error ? error.name : "unknown",
        });
      });
    }
    return result;
  }

  /** Keeps the database state and pins it with a fresh snapshot. */
  async #acceptReview(
    scope: string,
    idempotencyKey: string,
    fingerprint: string,
    offer: RecoveryOffer,
    occurredAt: string,
  ): Promise<RecoveryMutationResult> {
    const head = this.#projects.getProjectHead(offer.projectId);
    const snapshot = head === undefined ? null : parseHead(offer.projectId, head);
    if (snapshot === null) throw projectDataInvalid(head?.revision ?? null);

    const record = await this.#writeSnapshot(snapshot, occurredAt);
    const responseBody: RecoveryDecisionBody = {
      projectId: offer.projectId,
      decision: "accepted",
      revision: snapshot.revision,
      message: `${offer.projectName} was recovered at revision ${String(snapshot.revision)}.`,
    };
    try {
      return this.#commit(scope, idempotencyKey, fingerprint, responseBody, () => {
        this.#snapshots.record(record);
        this.#appendEvents(offer.projectId, occurredAt, [
          this.#recoveryEvent("accepted", "review", snapshot.revision),
        ]);
      });
    } catch (error) {
      await this.#snapshots.discardFile(record).catch(() => undefined);
      throw error;
    }
  }

  /** Writes the replayed state as the project head, with rebuilt undo checkpoints. */
  async #acceptRestore(
    scope: string,
    idempotencyKey: string,
    fingerprint: string,
    offer: RecoveryOffer,
    restore: PendingRestore,
    occurredAt: string,
  ): Promise<RecoveryMutationResult> {
    const restored: ProjectSnapshotV1 = {
      ...structuredClone(restore.state.snapshot),
      revision: restore.finalRevision,
    };
    if (!validateProject(restored).success) throw projectDataInvalid(restore.storedHeadRevision);

    const record = await this.#writeSnapshot(restored, occurredAt);
    const responseBody: RecoveryDecisionBody = {
      projectId: offer.projectId,
      decision: "accepted",
      revision: restored.revision,
      message:
        offer.lostRevisions === null
          ? `${offer.projectName} was restored at revision ${String(restored.revision)}.`
          : `${offer.projectName} was restored with edits up to revision ${String(offer.recoveredRevision)}. Later edits could not be recovered.`,
    };
    try {
      return this.#commit(scope, idempotencyKey, fingerprint, responseBody, () => {
        try {
          this.#projects.updateProjectHead({
            projectId: offer.projectId,
            previousRevision: restore.storedHeadRevision,
            revision: restored.revision,
            snapshotJson: JSON.stringify(restored),
            updatedAt: occurredAt,
          });
        } catch (error) {
          if (error instanceof StaleProjectHeadError) {
            throw new ServiceError(
              409,
              RECOVERY_ERROR_CODES.offerStale,
              "The project changed after the recovery offer was made. Restart OpenCut to review it again.",
            );
          }
          throw error;
        }
        this.#projects.truncateHistoryCheckpointsAfter(offer.projectId, -1);
        restore.state.checkpoints.forEach((checkpoint, position) => {
          this.#projects.insertHistoryCheckpoint(
            offer.projectId,
            position,
            JSON.stringify(toCheckpoint(checkpoint)),
          );
        });
        this.#snapshots.record(record);
        this.#appendEvents(offer.projectId, occurredAt, [
          {
            type: "project.revision_changed",
            payload: { revision: restored.revision, commandId: this.#createId() },
          },
          ...Object.keys(restored.variants)
            .sort()
            .map((variantId) => ({
              type: "preview.invalidated" as const,
              payload: { variantId, reasons: [...ALL_PREVIEW_TARGETS] },
            })),
          this.#recoveryEvent("accepted", "restore", restored.revision),
        ]);
      });
    } catch (error) {
      await this.#snapshots.discardFile(record).catch(() => undefined);
      throw error;
    }
  }

  async #writeSnapshot(snapshot: ProjectSnapshotV1, createdAt: string): Promise<SnapshotRecord> {
    try {
      return await writeProjectSnapshotFile(
        this.#snapshots,
        snapshot,
        "autosave",
        this.#createId(),
        createdAt,
      );
    } catch (error) {
      throw snapshotWriteError(error, snapshot.revision);
    }
  }

  /** Runs `work` and stores the idempotent response in one transaction. */
  #commit(
    scope: string,
    idempotencyKey: string,
    fingerprint: string,
    body: RecoveryDecisionBody,
    work: () => void,
  ): RecoveryMutationResult {
    return runInTransaction(this.#storage.database, (): RecoveryMutationResult => {
      const replay = this.#findReplay(scope, idempotencyKey, fingerprint);
      if (replay !== undefined) return replay;
      work();
      this.#projects.insertIdempotencyRecord({
        scope,
        idempotencyKey,
        requestFingerprint: fingerprint,
        responseStatus: 200,
        responseJson: JSON.stringify(body),
        createdAt: this.#now().toISOString(),
      });
      return { status: 200, body, replayed: false };
    });
  }

  #findReplay(
    scope: string,
    idempotencyKey: string,
    fingerprint: string,
  ): RecoveryMutationResult | undefined {
    const record = this.#projects.getIdempotencyRecord(scope, idempotencyKey);
    if (record === undefined) return undefined;
    if (record.requestFingerprint !== fingerprint) {
      throw new ServiceError(
        409,
        SERVICE_ERROR_CODES.idempotencyKeyConflict,
        "The idempotency key has already been used for a different request.",
      );
    }
    return {
      status: record.responseStatus,
      body: JSON.parse(record.responseJson) as RecoveryDecisionBody,
      replayed: true,
    };
  }

  #recoveryEvent(
    status: "offered" | "accepted" | "dismissed",
    kind: RecoveryOfferKind,
    revision: number | null,
  ): PendingEvent {
    return { type: "project.recovery_changed", payload: { status, kind, revision } };
  }

  #appendEvents(projectId: string, occurredAt: string, events: readonly PendingEvent[]): void {
    appendProjectEvents(this.#outbox, this.#createId, projectId, occurredAt, events);
  }
}

function describeStop(reason: ReplayStopReason | undefined): string {
  switch (reason) {
    case "INVALID_ENVELOPE":
      return "A later edit in the edit log is damaged.";
    case "HISTORY_UNAVAILABLE":
      return "A later undo or redo needs history that could not be recovered.";
    case "REVISION_GAP":
      return "The edit log is missing an entry.";
    default:
      return "A later edit could not be replayed.";
  }
}
