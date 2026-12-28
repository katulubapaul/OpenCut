import {
  CONTRACT_SCHEMA_VERSION,
  WebSocketEventV1Schema,
  type WebSocketEventV1,
} from "@opencut/contracts";
import type { OutboxRepository } from "@opencut/project-store/repository";

export interface PendingEvent {
  readonly type: WebSocketEventV1["type"];
  readonly payload: unknown;
}

/**
 * Validates events against the versioned event contract and appends them to the outbox.
 * Call inside the transaction that commits the change the events describe.
 */
export function appendProjectEvents(
  outbox: OutboxRepository,
  createId: () => string,
  projectId: string,
  occurredAt: string,
  events: readonly PendingEvent[],
): void {
  for (const event of events) {
    const record: WebSocketEventV1 = WebSocketEventV1Schema.parse({
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      eventId: createId(),
      projectId,
      occurredAt,
      type: event.type,
      payload: event.payload,
    });
    outbox.append(projectId, JSON.stringify(record), occurredAt);
  }
}
