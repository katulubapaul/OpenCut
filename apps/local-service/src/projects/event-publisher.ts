import type { DatabaseSync } from "node:sqlite";

import { OutboxRepository } from "@opencut/project-store/repository";
import { runInTransaction } from "@opencut/project-store/transaction";

import type { LocalServiceLogger } from "../server.js";

/** Receives serialized WebSocketEventV1 JSON for one subscribed project. */
export interface ProjectEventSink {
  send(eventJson: string): void;
}

export interface OutboxPublisherOptions {
  readonly now?: () => Date;
  readonly logger?: LocalServiceLogger;
  readonly batchSize?: number;
  /** Published events older than this are deleted during drains. */
  readonly publishedRetentionMs?: number;
}

const DEFAULT_BATCH_SIZE = 100;
const DEFAULT_PUBLISHED_RETENTION_MS = 60 * 60 * 1000;

/**
 * Delivers committed outbox events to WebSocket subscribers in commit order.
 *
 * Callers write events inside the same transaction as the change they describe and call
 * `drain()` after that transaction commits, so subscribers never see an event for a change
 * that rolled back. Delivery is at most once to the subscribers connected at drain time.
 * Events are notifications: clients that connect later or reconnect refetch the snapshot.
 */
export class OutboxPublisher {
  readonly #database: DatabaseSync;
  readonly #outbox: OutboxRepository;
  readonly #now: () => Date;
  readonly #logger: LocalServiceLogger | undefined;
  readonly #batchSize: number;
  readonly #retentionMs: number;
  readonly #subscribers = new Map<string, Set<ProjectEventSink>>();
  #draining = false;
  #drainRequested = false;

  public constructor(database: DatabaseSync, options: OutboxPublisherOptions = {}) {
    this.#database = database;
    this.#outbox = new OutboxRepository(database);
    this.#now = options.now ?? (() => new Date());
    this.#logger = options.logger;
    this.#batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.#retentionMs = options.publishedRetentionMs ?? DEFAULT_PUBLISHED_RETENTION_MS;
  }

  /** Registers a sink for one project's events. Returns an unsubscribe function. */
  public subscribe(projectId: string, sink: ProjectEventSink): () => void {
    let sinks = this.#subscribers.get(projectId);
    if (sinks === undefined) {
      sinks = new Set();
      this.#subscribers.set(projectId, sinks);
    }
    sinks.add(sink);

    return () => {
      const current = this.#subscribers.get(projectId);
      current?.delete(sink);
      if (current?.size === 0) {
        this.#subscribers.delete(projectId);
      }
    };
  }

  public subscriberCount(projectId: string): number {
    return this.#subscribers.get(projectId)?.size ?? 0;
  }

  /**
   * Publishes every committed, unpublished event. Must not be called while a transaction
   * is open on the connection. Re-entrant calls from a sink are folded into the active drain.
   * Returns the number of events published.
   */
  public drain(): number {
    if (this.#draining) {
      this.#drainRequested = true;
      return 0;
    }
    if (this.#database.isTransaction) {
      throw new Error("The outbox must be drained after the transaction commits.");
    }

    this.#draining = true;
    let published = 0;
    try {
      do {
        this.#drainRequested = false;
        for (;;) {
          const batch = this.#outbox.listUnpublished(this.#batchSize);
          if (batch.length === 0) {
            break;
          }

          for (const event of batch) {
            this.#deliver(event.projectId, event.eventJson);
          }

          const publishedAt = this.#now().toISOString();
          runInTransaction(this.#database, () => {
            for (const event of batch) {
              this.#outbox.markPublished(event.sequence, publishedAt);
            }
          });
          published += batch.length;
        }
      } while (this.#drainRequested);

      if (published > 0) {
        const cutoff = new Date(this.#now().getTime() - this.#retentionMs).toISOString();
        this.#outbox.prunePublished(cutoff);
      }
    } finally {
      this.#draining = false;
    }
    return published;
  }

  public close(): void {
    this.#subscribers.clear();
  }

  #deliver(projectId: string, eventJson: string): void {
    const sinks = this.#subscribers.get(projectId);
    if (sinks === undefined) {
      return;
    }
    for (const sink of [...sinks]) {
      try {
        sink.send(eventJson);
      } catch (error) {
        this.#logger?.warn("Project event delivery failed", {
          errorName: error instanceof Error ? error.name : "unknown",
        });
      }
    }
  }
}
