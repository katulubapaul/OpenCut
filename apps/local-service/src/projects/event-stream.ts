import { STATUS_CODES, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";

import { WebSocket, WebSocketServer } from "ws";

import {
  SERVICE_ERROR_CODES,
  ServiceError,
  toErrorResponseBody,
  toServiceError,
} from "../errors.js";
import {
  sessionTokensMatch,
  verifyHostHeader,
  verifyOrigin,
  verifyRemoteAddress,
  type RequestOriginPolicy,
} from "../security.js";
import type { OutboxPublisher } from "./event-publisher.js";

/** Subprotocol announcing the event contract version. The server echoes only this value. */
export const EVENTS_PROTOCOL = "opencut.events.v1";
/** Browsers cannot set WebSocket headers, so the session token arrives as a subprotocol. */
export const SESSION_PROTOCOL_PREFIX = "opencut.session.";

/** Close codes. 4401 tells the editor to stop reconnecting until it has a new token. */
export const EVENT_STREAM_CLOSE_CODES = {
  unauthorized: 4401,
  projectNotFound: 4404,
  goingAway: 1001,
  unsupportedData: 1003,
} as const;

const EVENTS_PATH_PATTERN = /^\/api\/projects\/([^/]+)\/events$/;
const MAX_CLIENT_PAYLOAD_BYTES = 1024;
const CLOSE_GRACE_MS = 500;

export interface ProjectEventStreamOptions {
  readonly httpServer: Server;
  readonly originPolicy: RequestOriginPolicy;
  readonly sessionToken: string;
  readonly publisher: OutboxPublisher;
  readonly isShuttingDown: () => boolean;
  /** True when the project exists. Called only after the session token is verified. */
  readonly projectExists: (projectId: string) => boolean;
}

export interface ProjectEventStream {
  /** Closes every client with 1001 and stops accepting upgrades. */
  close(): Promise<void>;
}

function parseProtocols(header: string | undefined): string[] {
  return (header ?? "")
    .split(",")
    .map((protocol) => protocol.trim())
    .filter((protocol) => protocol.length > 0);
}

function sessionTokenIsValid(expected: string, protocols: readonly string[]): boolean {
  const tokens = protocols
    .filter((protocol) => protocol.startsWith(SESSION_PROTOCOL_PREFIX))
    .map((protocol) => protocol.slice(SESSION_PROTOCOL_PREFIX.length));
  const [token] = tokens;
  return tokens.length === 1 && token !== undefined && sessionTokensMatch(expected, token);
}

function parseProjectId(target: string | undefined): string {
  const path = (target ?? "").split("?", 1)[0] ?? "";
  const encoded = EVENTS_PATH_PATTERN.exec(path)?.[1];
  if (encoded !== undefined) {
    try {
      return decodeURIComponent(encoded);
    } catch {
      // Fall through to not found.
    }
  }
  throw new ServiceError(
    404,
    SERVICE_ERROR_CODES.notFound,
    "The requested resource does not exist.",
  );
}

function rejectUpgrade(socket: Duplex, error: ServiceError): void {
  const body = JSON.stringify(toErrorResponseBody(error));
  const reason = STATUS_CODES[error.status] ?? "Error";
  socket.end(
    `HTTP/1.1 ${String(error.status)} ${reason}\r\n` +
      "Connection: close\r\n" +
      "Cache-Control: no-store\r\n" +
      "Content-Type: application/json; charset=utf-8\r\n" +
      `Content-Length: ${String(Buffer.byteLength(body))}\r\n\r\n` +
      body,
  );
}

/**
 * Serves `GET /api/projects/:projectId/events` WebSocket upgrades. Host, remote address,
 * and Origin follow the HTTP policy and fail at the HTTP level. The session token travels
 * as the `opencut.session.<token>` subprotocol; an invalid or missing token completes the
 * handshake and immediately closes with 4401 so the editor stops reconnecting.
 */
export function attachProjectEventStream(options: ProjectEventStreamOptions): ProjectEventStream {
  const server = new WebSocketServer({
    noServer: true,
    clientTracking: true,
    perMessageDeflate: false,
    maxPayload: MAX_CLIENT_PAYLOAD_BYTES,
    handleProtocols: (protocols) => (protocols.has(EVENTS_PROTOCOL) ? EVENTS_PROTOCOL : false),
  });
  let closed = false;

  const onUpgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): void => {
    socket.on("error", () => socket.destroy());

    let projectId: string;
    let protocols: string[];
    try {
      if (closed || options.isShuttingDown()) {
        throw new ServiceError(
          503,
          SERVICE_ERROR_CODES.serviceShuttingDown,
          "The local service is shutting down.",
        );
      }
      verifyRemoteAddress(request.socket.remoteAddress);
      verifyHostHeader(options.originPolicy, request.headers.host);
      verifyOrigin(options.originPolicy, request.headers.origin);
      projectId = parseProjectId(request.url);
      protocols = parseProtocols(request.headers["sec-websocket-protocol"]);
      if (!protocols.includes(EVENTS_PROTOCOL)) {
        throw new ServiceError(
          400,
          SERVICE_ERROR_CODES.unsupportedSubprotocol,
          `The WebSocket handshake must offer the ${EVENTS_PROTOCOL} subprotocol.`,
        );
      }
    } catch (error) {
      rejectUpgrade(socket, toServiceError(error));
      return;
    }

    server.handleUpgrade(request, socket, head, (client) => {
      client.on("error", () => client.terminate());

      if (!sessionTokenIsValid(options.sessionToken, protocols)) {
        client.close(EVENT_STREAM_CLOSE_CODES.unauthorized, "Session token invalid");
        return;
      }

      let exists = false;
      try {
        exists = options.projectExists(projectId);
      } catch {
        exists = false;
      }
      if (!exists) {
        client.close(EVENT_STREAM_CLOSE_CODES.projectNotFound, "Project not found");
        return;
      }

      const unsubscribe = options.publisher.subscribe(projectId, {
        send: (eventJson) => {
          if (client.readyState === WebSocket.OPEN) {
            client.send(eventJson);
          }
        },
      });
      client.on("close", unsubscribe);
      // The stream is server-to-client only.
      client.on("message", () =>
        client.close(EVENT_STREAM_CLOSE_CODES.unsupportedData, "Messages are not accepted"),
      );
    });
  };

  options.httpServer.on("upgrade", onUpgrade);

  return {
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      options.httpServer.off("upgrade", onUpgrade);

      const clients = [...server.clients];
      await Promise.all(
        clients.map(
          (client) =>
            new Promise<void>((resolve) => {
              if (client.readyState === WebSocket.CLOSED) {
                resolve();
                return;
              }
              const timer = setTimeout(() => {
                client.terminate();
                resolve();
              }, CLOSE_GRACE_MS);
              client.once("close", () => {
                clearTimeout(timer);
                resolve();
              });
              client.close(EVENT_STREAM_CLOSE_CODES.goingAway, "Service shutting down");
            }),
        ),
      );
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
