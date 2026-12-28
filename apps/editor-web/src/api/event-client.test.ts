import type { WebSocketEventV1 } from "@opencut/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  backoffDelay,
  createEventClient,
  DEFAULT_BACKOFF,
  type ConnectionStatus,
  type ResyncReason,
  type WebSocketLike,
} from "./event-client.js";

class FakeSocket implements WebSocketLike {
  public onopen: WebSocketLike["onopen"] = null;
  public onmessage: WebSocketLike["onmessage"] = null;
  public onclose: WebSocketLike["onclose"] = null;
  public onerror: WebSocketLike["onerror"] = null;
  public closedWith: number | null = null;

  public constructor(
    public readonly url: string,
    public readonly protocols: string[],
  ) {}

  public open(): void {
    this.onopen?.({});
  }

  public send(event: unknown): void {
    this.onmessage?.({ data: typeof event === "string" ? event : JSON.stringify(event) });
  }

  public drop(code = 1006): void {
    this.onclose?.({ code });
  }

  public close(code?: number): void {
    this.closedWith = code ?? 1000;
    this.onclose?.({ code: this.closedWith });
  }
}

function revisionEvent(
  revision: number,
  eventId = `event-${revision}`,
  projectId = "p1",
): WebSocketEventV1 {
  return {
    schemaVersion: 1,
    eventId,
    projectId,
    occurredAt: "2025-01-01T00:00:00.000Z",
    type: "project.revision_changed",
    payload: { revision, commandId: `command-${revision}` },
  };
}

function setup(knownRevision: number | null = 3) {
  const sockets: FakeSocket[] = [];
  const events: WebSocketEventV1[] = [];
  const resyncs: ResyncReason[] = [];
  const statuses: ConnectionStatus[] = [];
  const invalid: string[] = [];
  let known = knownRevision;
  const client = createEventClient({
    projectId: "p1",
    endpoint: {
      url: "ws://127.0.0.1:4310/api/projects/p1/events",
      protocols: ["opencut.events.v1"],
    },
    createSocket: (url, protocols) => {
      const socket = new FakeSocket(url, protocols);
      sockets.push(socket);
      return socket;
    },
    random: () => 1,
    getKnownRevision: () => known,
    onEvent: (event) => events.push(event),
    onResync: (reason) => resyncs.push(reason),
    onStatusChange: (status) => statuses.push(status),
    onInvalidMessage: (reason) => invalid.push(reason),
  });
  return {
    client,
    sockets,
    events,
    resyncs,
    statuses,
    invalid,
    setKnown: (value: number) => {
      known = value;
    },
    latest: () => {
      const socket = sockets.at(-1);
      if (socket === undefined) throw new Error("No socket created");
      return socket;
    },
  };
}

describe("event client", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("delivers the next revision and drops duplicates, stale revisions, and foreign or malformed events", () => {
    const harness = setup(3);
    harness.client.start();
    const socket = harness.latest();
    socket.open();

    socket.send(revisionEvent(4));
    socket.send(revisionEvent(4));
    socket.send(revisionEvent(2, "event-old"));
    socket.send(revisionEvent(4, "event-foreign", "other-project"));
    socket.send("not json");
    socket.send({ type: "project.revision_changed" });

    expect(harness.events.map((event) => event.eventId)).toEqual(["event-4"]);
    expect(harness.invalid).toHaveLength(3);
    expect(harness.resyncs).toEqual([]);
  });

  it("requests a resync when a revision gap is detected", () => {
    const harness = setup(3);
    harness.client.start();
    harness.latest().open();

    harness.latest().send(revisionEvent(6));

    expect(harness.resyncs).toEqual(["revision_gap"]);
    expect(harness.events).toEqual([]);
  });

  it("reconnects with exponential backoff and resyncs after reconnecting", () => {
    const harness = setup();
    harness.client.start();
    harness.latest().open();
    expect(harness.statuses).toEqual(["connecting", "open"]);

    harness.latest().drop();
    expect(harness.client.status).toBe("reconnecting");
    vi.advanceTimersByTime(DEFAULT_BACKOFF.initialDelayMs - 1);
    expect(harness.sockets).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(harness.sockets).toHaveLength(2);

    // The second attempt fails before opening, so the next delay doubles.
    harness.latest().drop();
    vi.advanceTimersByTime(DEFAULT_BACKOFF.initialDelayMs * 2 - 1);
    expect(harness.sockets).toHaveLength(2);
    vi.advanceTimersByTime(1);
    expect(harness.sockets).toHaveLength(3);

    harness.latest().open();
    expect(harness.client.status).toBe("open");
    expect(harness.resyncs).toEqual(["reconnected"]);

    // A successful open resets the backoff.
    harness.latest().drop();
    vi.advanceTimersByTime(DEFAULT_BACKOFF.initialDelayMs);
    expect(harness.sockets).toHaveLength(4);
  });

  it("caps the backoff delay", () => {
    expect(backoffDelay(20, DEFAULT_BACKOFF, () => 1)).toBe(DEFAULT_BACKOFF.maxDelayMs);
    expect(backoffDelay(0, DEFAULT_BACKOFF, () => 0)).toBe(DEFAULT_BACKOFF.initialDelayMs / 2);
  });

  it("stops reconnecting when the service rejects the session", () => {
    const harness = setup();
    harness.client.start();
    harness.latest().open();
    harness.latest().drop(4401);

    vi.advanceTimersByTime(60_000);
    expect(harness.sockets).toHaveLength(1);
    expect(harness.client.status).toBe("unauthorized");
  });

  it("does not reconnect after stop", () => {
    const harness = setup();
    harness.client.start();
    const socket = harness.latest();
    socket.open();

    harness.client.stop();
    vi.advanceTimersByTime(60_000);

    expect(socket.closedWith).toBe(1000);
    expect(harness.sockets).toHaveLength(1);
    expect(harness.client.status).toBe("closed");
  });
});
