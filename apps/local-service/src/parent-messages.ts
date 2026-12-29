/*
 * Messages between the Local Service and a parent process that started it with an IPC
 * channel, such as the desktop app. The service announces where it listens; the parent
 * asks it to stop. No other messages are sent or accepted.
 */

export const SERVICE_READY_MESSAGE = "opencut-service-ready";
export const SERVICE_SHUTDOWN_MESSAGE = "opencut-service-shutdown";

export interface ServiceReadyMessage {
  readonly type: typeof SERVICE_READY_MESSAGE;
  /** Loopback origin, e.g. `http://127.0.0.1:41234`. */
  readonly origin: string;
  /** Per-launch session token for the editor window. */
  readonly sessionToken: string;
  /** False when the editor is not built, so only the API is served. */
  readonly editor: boolean;
}

export interface ServiceShutdownMessage {
  readonly type: typeof SERVICE_SHUTDOWN_MESSAGE;
}

export function isServiceShutdownMessage(value: unknown): value is ServiceShutdownMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { type?: unknown }).type === SERVICE_SHUTDOWN_MESSAGE
  );
}

/** The ready message, or null when the value is anything else. */
export function readServiceReadyMessage(value: unknown): ServiceReadyMessage | null {
  if (typeof value !== "object" || value === null) return null;
  const message = value as Record<string, unknown>;
  if (message.type !== SERVICE_READY_MESSAGE) return null;
  const { origin, sessionToken, editor } = message;
  if (typeof origin !== "string" || typeof sessionToken !== "string") return null;
  if (typeof editor !== "boolean" || sessionToken.length === 0) return null;
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return null;
  }
  // Only a loopback http origin is accepted, exactly as the service reports it.
  if (url.protocol !== "http:" || url.origin !== origin) return null;
  if (url.hostname !== "127.0.0.1" && url.hostname !== "[::1]" && url.hostname !== "localhost") {
    return null;
  }
  return { type: SERVICE_READY_MESSAGE, origin, sessionToken, editor };
}
