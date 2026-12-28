import { WebSocketEventV1Schema, type WebSocketEventV1 } from "@opencut/contracts";

import type { EventsEndpoint } from "./service-client.js";

export type ConnectionStatus =
  "idle" | "connecting" | "open" | "reconnecting" | "unauthorized" | "closed";

export type ResyncReason = "reconnected" | "revision_gap";

/** The subset of the browser WebSocket API the event client depends on. */
export interface WebSocketLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number; reason?: string }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  close(code?: number, reason?: string): void;
}

export type WebSocketFactory = (url: string, protocols: string[]) => WebSocketLike;

export interface BackoffOptions {
  initialDelayMs: number;
  maxDelayMs: number;
  factor: number;
}

export interface EventClientHandlers {
  /** Latest revision the store holds; used to drop stale events and detect gaps. */
  getKnownRevision(): number | null;
  onEvent(event: WebSocketEventV1): void;
  /** The client may have missed events and the store must refetch the snapshot. */
  onResync(reason: ResyncReason): void;
  onStatusChange(status: ConnectionStatus): void;
  onInvalidMessage?(reason: string): void;
}

export interface EventClientOptions extends EventClientHandlers {
  projectId: string;
  endpoint: EventsEndpoint;
  createSocket?: WebSocketFactory;
  backoff?: Partial<BackoffOptions>;
  /** Returns a value in [0, 1); injectable for deterministic jitter in tests. */
  random?: () => number;
}

export interface EventClient {
  start(): void;
  stop(): void;
  readonly status: ConnectionStatus;
}

/** Close codes after which reconnecting cannot succeed without a new session token. */
const UNAUTHORIZED_CLOSE_CODES = new Set([1008, 4401, 4403]);
const NORMAL_CLOSE = 1000;
const DEDUPE_WINDOW = 256;

export const DEFAULT_BACKOFF: BackoffOptions = {
  initialDelayMs: 500,
  maxDelayMs: 30_000,
  factor: 2,
};

/** Full-jitter exponential backoff: a random delay up to the capped exponential bound. */
export function backoffDelay(
  attempt: number,
  options: BackoffOptions,
  random: () => number,
): number {
  const bound = Math.min(options.maxDelayMs, options.initialDelayMs * options.factor ** attempt);
  return Math.max(options.initialDelayMs / 2, Math.round(bound * random()));
}

function defaultSocketFactory(url: string, protocols: string[]): WebSocketLike {
  return new WebSocket(url, protocols) as unknown as WebSocketLike;
}

export function createEventClient(options: EventClientOptions): EventClient {
  const createSocket = options.createSocket ?? defaultSocketFactory;
  const backoff: BackoffOptions = { ...DEFAULT_BACKOFF, ...options.backoff };
  const random = options.random ?? Math.random;

  let socket: WebSocketLike | null = null;
  let status: ConnectionStatus = "idle";
  let stopped = false;
  let attempt = 0;
  let hasOpened = false;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const seenEventIds: string[] = [];

  function setStatus(next: ConnectionStatus): void {
    if (status === next) return;
    status = next;
    options.onStatusChange(next);
  }

  function rememberEvent(eventId: string): boolean {
    if (seenEventIds.includes(eventId)) return false;
    seenEventIds.push(eventId);
    if (seenEventIds.length > DEDUPE_WINDOW) seenEventIds.shift();
    return true;
  }

  function handleMessage(data: unknown): void {
    if (typeof data !== "string") {
      options.onInvalidMessage?.("Event messages must be JSON text.");
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(data) as unknown;
    } catch {
      options.onInvalidMessage?.("Event message is not valid JSON.");
      return;
    }
    const parsed = WebSocketEventV1Schema.safeParse(raw);
    if (!parsed.success) {
      options.onInvalidMessage?.("Event message does not match the event contract.");
      return;
    }
    const event = parsed.data;
    if (event.projectId !== options.projectId) {
      options.onInvalidMessage?.("Event message belongs to a different project.");
      return;
    }
    if (!rememberEvent(event.eventId)) return;

    if (event.type === "project.revision_changed") {
      const known = options.getKnownRevision();
      if (known !== null) {
        if (event.payload.revision <= known) return;
        if (event.payload.revision > known + 1) {
          options.onResync("revision_gap");
          return;
        }
      }
    }
    options.onEvent(event);
  }

  function scheduleReconnect(): void {
    const delay = backoffDelay(attempt, backoff, random);
    attempt += 1;
    setStatus("reconnecting");
    retryTimer = setTimeout(() => {
      retryTimer = null;
      connect();
    }, delay);
  }

  function connect(): void {
    if (stopped) return;
    setStatus(hasOpened ? "reconnecting" : "connecting");
    let current: WebSocketLike;
    try {
      current = createSocket(options.endpoint.url, options.endpoint.protocols);
    } catch {
      scheduleReconnect();
      return;
    }
    socket = current;

    current.onopen = () => {
      if (socket !== current || stopped) return;
      attempt = 0;
      const isReconnect = hasOpened;
      hasOpened = true;
      setStatus("open");
      if (isReconnect) options.onResync("reconnected");
    };
    current.onmessage = (event) => {
      if (socket !== current || stopped) return;
      handleMessage(event.data);
    };
    current.onerror = () => {
      // Browsers follow every error with a close event, which drives reconnection.
    };
    current.onclose = (event) => {
      if (socket !== current) return;
      socket = null;
      if (stopped) {
        setStatus("closed");
        return;
      }
      if (UNAUTHORIZED_CLOSE_CODES.has(event.code)) {
        stopped = true;
        setStatus("unauthorized");
        return;
      }
      scheduleReconnect();
    };
  }

  return {
    get status() {
      return status;
    },
    start() {
      if (socket !== null || retryTimer !== null) return;
      stopped = false;
      connect();
    },
    stop() {
      stopped = true;
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      const current = socket;
      socket = null;
      current?.close(NORMAL_CLOSE, "client closed");
      setStatus("closed");
    },
  };
}
