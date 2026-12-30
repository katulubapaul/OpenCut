import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { Readable } from "node:stream";

import {
  openProjectStoreDatabase,
  type ProjectStoreDatabase,
} from "@opencut/project-store/database";

import {
  SERVICE_ERROR_CODES,
  ServiceError,
  toErrorResponseBody,
  toServiceError,
} from "./errors.js";
import { DEFAULT_BODY_LIMIT_BYTES, readJsonBody } from "./request-body.js";
import { isEditorPath, StaticSite } from "./static-site.js";
import { defineRoute, HTTP_METHODS, type AnyRoute, type HttpMethod, Router } from "./router.js";
import {
  allowedHostHeaders,
  assertLoopbackBindHost,
  generateSessionToken,
  isLoopbackAddress,
  LoopbackBindingError,
  normalizeAllowedOrigin,
  selfOrigins,
  verifyHostHeader,
  verifyOrigin,
  verifyRemoteAddress,
  verifySessionToken,
  type LoopbackBindHost,
  type RequestOriginPolicy,
} from "./security.js";

export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;

export interface LocalServiceLogger {
  info(message: string, fields?: Readonly<Record<string, unknown>>): void;
  warn(message: string, fields?: Readonly<Record<string, unknown>>): void;
  error(message: string, fields?: Readonly<Record<string, unknown>>): void;
}

const silentLogger: LocalServiceLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export type ShutdownHook = () => void | Promise<void>;

/** Services shared with route handlers. Task-specific routes extend behavior through closures. */
export interface LocalServiceContext {
  readonly storage: ProjectStoreDatabase;
  readonly logger: LocalServiceLogger;
  /** Aborted as soon as graceful shutdown begins. */
  readonly shutdownSignal: AbortSignal;
  /**
   * Registers cleanup that runs during shutdown after the listener stops accepting
   * connections and before the database closes. Hooks run in reverse registration order.
   * After hooks finish, connections without an HTTP request in progress (including any
   * upgraded sockets the hook did not close) are destroyed.
   */
  registerShutdownHook(hook: ShutdownHook): void;
}

export type LocalServiceRoute = AnyRoute<LocalServiceContext>;

export interface LocalServiceOptions {
  /** Directory containing the SQLite database and project directories. */
  readonly dataRoot: string;
  /** Loopback address to bind. Defaults to 127.0.0.1. Hostnames and wildcard addresses are rejected. */
  readonly host?: string;
  /** TCP port. Defaults to 0, which selects a free port. */
  readonly port?: number;
  /** Additional loopback browser origins, such as a development server for the editor. */
  readonly allowedOrigins?: readonly string[];
  /** Creates the application routes. Called once after storage opens. */
  readonly routes?: (context: LocalServiceContext) => readonly LocalServiceRoute[];
  readonly shutdownTimeoutMs?: number;
  readonly bodyLimitBytes?: number;
  readonly logger?: LocalServiceLogger;
  /**
   * Folder with the editor's production build (index.html and assets). When set, the
   * service serves the editor at every path outside /api, so its printed link opens the
   * editor directly.
   */
  readonly editorRoot?: string;
}

export interface LocalServiceHandle {
  readonly host: LoopbackBindHost;
  readonly port: number;
  /** Base URL of the service, for example `http://127.0.0.1:43210`. */
  readonly origin: string;
  /** High-entropy token generated for this launch. Never log or persist it. */
  readonly sessionToken: string;
  readonly allowedOrigins: readonly string[];
  readonly storage: ProjectStoreDatabase;
  /** Underlying server, exposed so later tasks can attach WebSocket upgrades. */
  readonly httpServer: Server;
  /** Origin and Host policy, reusable for authorizing WebSocket upgrade requests. */
  readonly originPolicy: RequestOriginPolicy;
  readonly isShuttingDown: () => boolean;
  /** Gracefully stops the service. Safe to call more than once. */
  close(): Promise<void>;
}

const CORS_ALLOWED_HEADERS = "Authorization, Content-Type, Idempotency-Key";
const CORS_MAX_AGE_SECONDS = "600";

interface PendingResponse {
  readonly status: number;
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string>>;
  readonly stream?: Readable;
}

function healthRoute(): LocalServiceRoute {
  return defineRoute<LocalServiceContext>({
    method: "GET",
    path: "/api/health",
    auth: "public",
    handler: () => ({ status: 200, body: { status: "ok" } }),
  });
}

function isHttpMethod(method: string | undefined): method is HttpMethod {
  return (HTTP_METHODS as readonly string[]).includes(method ?? "");
}

const DOT_SEGMENT_PATTERN = /^(?:\.|%2e){1,2}$/i;

/**
 * Parses an origin-form request target. WHATWG URL parsing would silently resolve dot
 * segments and treat backslashes as separators, routing a request somewhere other than
 * what the client wrote, so such targets are rejected before parsing.
 */
function parseRequestTarget(target: string | undefined, base: string): URL {
  const raw = target ?? "/";
  const rawPath = raw.split(/[?#]/, 1)[0] ?? "";

  if (
    !rawPath.startsWith("/") ||
    rawPath.includes("\\") ||
    rawPath.split("/").some((segment) => DOT_SEGMENT_PATTERN.test(segment))
  ) {
    throw new ServiceError(
      400,
      SERVICE_ERROR_CODES.invalidPathParameter,
      "The request path is invalid.",
    );
  }

  return new URL(raw, base);
}

function listen(server: Server, host: string, port: number): Promise<AddressInfo> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error): void => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve(server.address() as AddressInfo);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen({ host, port, exclusive: true });
  });
}

/**
 * Opens project storage and starts the loopback-only local application service.
 */
export async function startLocalService(options: LocalServiceOptions): Promise<LocalServiceHandle> {
  const host = options.host ?? "127.0.0.1";
  assertLoopbackBindHost(host);

  const port = options.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65_535) {
    throw new RangeError("port must be an integer between 0 and 65535.");
  }

  const configuredOrigins = (options.allowedOrigins ?? []).map(normalizeAllowedOrigin);
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const bodyLimitBytes = options.bodyLimitBytes ?? DEFAULT_BODY_LIMIT_BYTES;
  const logger = options.logger ?? silentLogger;
  const sessionToken = generateSessionToken();

  const storage = await openProjectStoreDatabase(options.dataRoot);
  const shutdownController = new AbortController();
  const shutdownHooks: ShutdownHook[] = [];
  const sockets = new Set<Socket>();
  const activeRequests = new WeakMap<Socket, number>();
  const requestControllers = new Set<AbortController>();
  let shuttingDown = false;

  const context: LocalServiceContext = {
    storage,
    logger,
    shutdownSignal: shutdownController.signal,
    registerShutdownHook: (hook) => {
      if (shuttingDown) {
        throw new Error("Cannot register a shutdown hook after shutdown has started.");
      }
      shutdownHooks.push(hook);
    },
  };

  const editorSite = options.editorRoot === undefined ? null : new StaticSite(options.editorRoot);
  const router = new Router<LocalServiceContext>();
  let policy: RequestOriginPolicy = { allowedOrigins: new Set(), allowedHosts: new Set() };
  let selfOrigin = "";

  const server = createServer();

  try {
    router.add(healthRoute());
    for (const route of options.routes?.(context) ?? []) {
      router.add(route);
    }

    server.on("connection", (socket) => {
      sockets.add(socket);
      activeRequests.set(socket, 0);
      socket.once("close", () => sockets.delete(socket));
    });

    server.on("request", (request, response) => {
      const socket = request.socket;
      activeRequests.set(socket, (activeRequests.get(socket) ?? 0) + 1);
      response.once("close", () => {
        const remaining = (activeRequests.get(socket) ?? 1) - 1;
        activeRequests.set(socket, remaining);
        if (shuttingDown && remaining === 0) {
          socket.destroySoon();
        }
      });
      void handleRequest(request, response);
    });

    const address = await listen(server, host, port);
    if (!isLoopbackAddress(address.address)) {
      throw new LoopbackBindingError(address.address);
    }

    const ownOrigins = selfOrigins(host, address.port);
    selfOrigin = ownOrigins[0] ?? "";
    policy = {
      allowedOrigins: new Set([...ownOrigins, ...configuredOrigins]),
      allowedHosts: allowedHostHeaders(host, address.port),
    };

    logger.info("Local service listening", { host, port: address.port });

    let closePromise: Promise<void> | undefined;

    const close = (): Promise<void> => {
      closePromise ??= shutdown();
      return closePromise;
    };

    async function shutdown(): Promise<void> {
      shuttingDown = true;
      shutdownController.abort();
      logger.info("Local service shutting down");

      const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();

      const failures: unknown[] = [];
      for (const hook of [...shutdownHooks].reverse()) {
        try {
          await hook();
        } catch (error) {
          failures.push(error);
          logger.error("Shutdown hook failed", {
            errorName: error instanceof Error ? error.name : "unknown",
          });
        }
      }

      // Connections with no request in progress (fresh or keep-alive) cannot finish on their own.
      for (const socket of sockets) {
        if ((activeRequests.get(socket) ?? 0) === 0) {
          socket.destroy();
        }
      }

      const forceTimer = setTimeout(() => {
        logger.warn("Forcing remaining connections closed", { openSockets: sockets.size });
        for (const controller of requestControllers) {
          controller.abort();
        }
        server.closeAllConnections();
        for (const socket of sockets) {
          socket.destroy();
        }
      }, shutdownTimeoutMs);

      await serverClosed;
      clearTimeout(forceTimer);

      try {
        storage.database.close();
      } catch (error) {
        failures.push(error);
      }

      logger.info("Local service stopped");

      if (failures.length > 0) {
        throw new AggregateError(failures, "One or more resources failed to close cleanly.");
      }
    }

    return {
      host,
      port: address.port,
      origin: selfOrigin,
      sessionToken,
      allowedOrigins: [...policy.allowedOrigins],
      storage,
      httpServer: server,
      originPolicy: policy,
      isShuttingDown: () => shuttingDown,
      close,
    };
  } catch (error) {
    if (server.listening) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    storage.database.close();
    throw error;
  }

  async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const requestController = new AbortController();
    requestControllers.add(requestController);
    response.once("close", () => {
      requestControllers.delete(requestController);
      if (!response.writableFinished) {
        requestController.abort();
      }
    });

    let corsOrigin: string | null = null;
    const headOnly = request.method === "HEAD";

    try {
      if (shuttingDown) {
        throw new ServiceError(
          503,
          SERVICE_ERROR_CODES.serviceShuttingDown,
          "The local service is shutting down.",
        );
      }

      verifyRemoteAddress(request.socket.remoteAddress);
      verifyHostHeader(policy, request.headers.host);
      corsOrigin = verifyOrigin(policy, request.headers.origin);

      const url = parseRequestTarget(request.url, selfOrigin);

      if (request.method === "OPTIONS") {
        sendPreflight(response, url.pathname, corsOrigin);
        return;
      }

      const method = request.method;
      if (!isHttpMethod(method)) {
        throw new ServiceError(
          405,
          SERVICE_ERROR_CODES.methodNotAllowed,
          "The HTTP method is not supported.",
        );
      }

      // The editor's pages and assets are public: the browser loads them before it has
      // the session token, which arrives in the URL fragment. Loopback, Host and Origin
      // checks above still apply.
      if (
        editorSite !== null &&
        (method === "GET" || method === "HEAD") &&
        isEditorPath(url.pathname)
      ) {
        const file = await editorSite.open(url.pathname, headOnly);
        send(
          request,
          response,
          {
            status: file.status,
            body: undefined,
            headers: file.headers,
            ...(file.stream === null ? {} : { stream: file.stream }),
          },
          corsOrigin,
          headOnly,
        );
        return;
      }

      const match = router.match(method === "HEAD" ? "GET" : method, url.pathname);

      if (match.route.auth === "session") {
        verifySessionToken(sessionToken, request.headers.authorization);
      }

      const body = match.route.rawBody
        ? undefined
        : await readJsonBody(request, match.route.bodySchema, bodyLimitBytes);

      const result = await match.route.handler({
        request,
        url,
        params: match.params,
        body,
        services: context,
        signal: requestController.signal,
      });

      send(
        request,
        response,
        {
          status: result.status,
          body: result.body,
          headers: result.headers ?? {},
          ...(result.stream === undefined ? {} : { stream: result.stream }),
        },
        corsOrigin,
        headOnly,
      );
    } catch (error) {
      const serviceError = toServiceError(error);
      if (serviceError.status >= 500 && serviceError.code === SERVICE_ERROR_CODES.internalError) {
        logger.error("Unhandled request error", {
          method: request.method,
          errorName: error instanceof Error ? error.name : "unknown",
        });
      }

      send(
        request,
        response,
        {
          status: serviceError.status,
          body: toErrorResponseBody(serviceError),
          headers: serviceError.headers,
        },
        corsOrigin,
        headOnly,
      );
    }
  }

  function sendPreflight(
    response: ServerResponse,
    pathname: string,
    corsOrigin: string | null,
  ): void {
    const methods = router.methodsFor(pathname);
    if (methods.length === 0) {
      throw new ServiceError(
        404,
        SERVICE_ERROR_CODES.notFound,
        "The requested resource does not exist.",
      );
    }

    const allowed = [
      ...new Set([...methods, ...(methods.includes("GET") ? ["HEAD"] : []), "OPTIONS"]),
    ].join(", ");
    const headers: Record<string, string> = { Allow: allowed };

    if (corsOrigin !== null) {
      headers["Access-Control-Allow-Origin"] = corsOrigin;
      headers["Access-Control-Allow-Methods"] = allowed;
      headers["Access-Control-Allow-Headers"] = CORS_ALLOWED_HEADERS;
      headers["Access-Control-Max-Age"] = CORS_MAX_AGE_SECONDS;
      headers.Vary = "Origin";
    }

    response.writeHead(204, headers);
    response.end();
  }

  function send(
    request: IncomingMessage,
    response: ServerResponse,
    pending: PendingResponse,
    corsOrigin: string | null,
    headOnly: boolean,
  ): void {
    if (response.headersSent || response.destroyed) {
      pending.stream?.destroy();
      response.destroy();
      return;
    }

    const headers: Record<string, string> = {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...pending.headers,
    };

    const payload =
      pending.body === undefined || pending.stream !== undefined
        ? undefined
        : JSON.stringify(pending.body);
    if (payload !== undefined) {
      headers["Content-Type"] = "application/json; charset=utf-8";
      headers["Content-Length"] = String(Buffer.byteLength(payload));
    }

    if (corsOrigin !== null) {
      headers["Access-Control-Allow-Origin"] = corsOrigin;
      headers.Vary = "Origin";
    }

    // Close the connection when shutting down or when an unread request body remains.
    if (shuttingDown || !request.complete) {
      headers.Connection = "close";
    }

    response.writeHead(pending.status, headers);
    const stream = pending.stream;
    if (stream === undefined) {
      response.end(headOnly ? undefined : payload);
      return;
    }
    if (headOnly) {
      stream.destroy();
      response.end();
      return;
    }
    // A read error after headers were sent can only end the connection.
    stream.once("error", () => response.destroy());
    response.once("close", () => stream.destroy());
    stream.pipe(response);
  }
}
