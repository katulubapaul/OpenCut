import type { Readable } from "node:stream";
import type { IncomingMessage } from "node:http";

import { SERVICE_ERROR_CODES, ServiceError } from "./errors.js";
import type { RequestSchema } from "./request-body.js";

export const HTTP_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"] as const;
export type HttpMethod = (typeof HTTP_METHODS)[number];

const MUTATING_METHODS: ReadonlySet<HttpMethod> = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export function isMutatingMethod(method: HttpMethod): boolean {
  return MUTATING_METHODS.has(method);
}

/**
 * `session` routes require the launch session token. `public` is allowed only for
 * non-mutating methods: liveness checks that expose no project data, and media reads
 * that authorize themselves with a signed, expiring capability in the path.
 */
export type RouteAuth = "session" | "public";

export interface RouteResponse {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Raw response bytes, such as a media file range. When set, `body` is ignored and the
   * route supplies Content-Type and Content-Length in `headers`.
   */
  readonly stream?: Readable;
}

export interface RouteRequestContext<TBody, TServices> {
  readonly request: IncomingMessage;
  readonly url: URL;
  readonly params: Readonly<Record<string, string>>;
  readonly body: TBody;
  readonly services: TServices;
  /** Aborted when the client disconnects or the service begins a forced shutdown. */
  readonly signal: AbortSignal;
}

export interface RouteDefinition<TBody, TServices> {
  readonly method: HttpMethod;
  /** Path pattern such as `/api/projects/:projectId/commands`. */
  readonly path: string;
  readonly auth?: RouteAuth;
  readonly bodySchema?: RequestSchema<TBody>;
  /**
   * The handler reads the request body itself from `request` (for uploaded files), with
   * its own size limit. Only for session routes; `bodySchema` must not be set.
   */
  readonly rawBody?: boolean;
  readonly handler: (
    context: RouteRequestContext<TBody, TServices>,
  ) => RouteResponse | Promise<RouteResponse>;
}

/** Type-erased route stored by the router. */
export interface AnyRoute<TServices> {
  readonly method: HttpMethod;
  readonly path: string;
  readonly auth: RouteAuth;
  readonly bodySchema: RequestSchema<unknown> | undefined;
  readonly rawBody: boolean;
  readonly handler: (
    context: RouteRequestContext<unknown, TServices>,
  ) => RouteResponse | Promise<RouteResponse>;
}

/**
 * Preserves the body type between `bodySchema` and `handler` for route authors.
 * Routes without a body schema receive `undefined` as the body.
 */
export function defineRoute<TServices, TBody = undefined>(
  route: RouteDefinition<TBody, TServices>,
): AnyRoute<TServices> {
  const auth = route.auth ?? "session";

  if (auth === "public" && isMutatingMethod(route.method)) {
    throw new TypeError(
      `Mutating route ${route.method} ${route.path} must require the session token.`,
    );
  }

  if (route.rawBody === true && (auth !== "session" || route.bodySchema !== undefined)) {
    throw new TypeError(
      `Raw-body route ${route.method} ${route.path} must require the session token and have no body schema.`,
    );
  }

  return {
    method: route.method,
    path: route.path,
    auth,
    bodySchema: route.bodySchema as RequestSchema<unknown> | undefined,
    rawBody: route.rawBody === true,
    handler: route.handler as AnyRoute<TServices>["handler"],
  };
}

interface CompiledRoute<TServices> {
  readonly route: AnyRoute<TServices>;
  readonly segments: readonly string[];
}

export interface RouteMatch<TServices> {
  readonly route: AnyRoute<TServices>;
  readonly params: Readonly<Record<string, string>>;
}

const PARAM_PATTERN = /^:([A-Za-z][A-Za-z0-9_]*)$/;
const FORBIDDEN_PARAM_CHARACTERS = /[/\\\0]/;

function splitPath(path: string): string[] {
  return path.split("/").filter((segment) => segment.length > 0);
}

function decodeParam(raw: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    throw invalidParam();
  }

  if (decoded === "." || decoded === ".." || FORBIDDEN_PARAM_CHARACTERS.test(decoded)) {
    throw invalidParam();
  }

  return decoded;
}

function invalidParam(): ServiceError {
  return new ServiceError(
    400,
    SERVICE_ERROR_CODES.invalidPathParameter,
    "A URL path parameter is invalid.",
  );
}

export class Router<TServices> {
  readonly #routes: CompiledRoute<TServices>[] = [];

  public add(route: AnyRoute<TServices>): void {
    if (!route.path.startsWith("/")) {
      throw new TypeError(`Route path "${route.path}" must start with "/".`);
    }

    const segments = splitPath(route.path);
    const duplicate = this.#routes.some(
      (existing) =>
        existing.route.method === route.method &&
        existing.segments.length === segments.length &&
        existing.segments.every((segment, index) => {
          const other = segments[index];
          return (
            segment === other || (PARAM_PATTERN.test(segment) && PARAM_PATTERN.test(other ?? ""))
          );
        }),
    );

    if (duplicate) {
      throw new TypeError(`Route ${route.method} ${route.path} is already registered.`);
    }

    this.#routes.push({ route, segments });
  }

  /**
   * Finds the route for a method and pathname. Throws NOT_FOUND when no pattern matches
   * and METHOD_NOT_ALLOWED when the pattern exists for other methods.
   */
  public match(method: string, pathname: string): RouteMatch<TServices> {
    const requestSegments = splitPath(pathname);
    const allowed = new Set<HttpMethod>();

    for (const compiled of this.#routes) {
      const params = this.#matchSegments(compiled.segments, requestSegments);
      if (params === null) {
        continue;
      }

      if (compiled.route.method === method) {
        return { route: compiled.route, params };
      }

      allowed.add(compiled.route.method);
    }

    if (allowed.size > 0) {
      if (allowed.has("GET")) {
        allowed.add("HEAD");
      }
      const allowHeader = [...allowed, "OPTIONS"].join(", ");
      throw new ServiceError(
        405,
        SERVICE_ERROR_CODES.methodNotAllowed,
        "The HTTP method is not allowed for this resource.",
        {
          details: { allowedMethods: [...allowed] },
          headers: { Allow: allowHeader },
        },
      );
    }

    throw new ServiceError(
      404,
      SERVICE_ERROR_CODES.notFound,
      "The requested resource does not exist.",
    );
  }

  /** Returns the methods registered for a pathname, used for CORS preflight responses. */
  public methodsFor(pathname: string): HttpMethod[] {
    const requestSegments = splitPath(pathname);
    return this.#routes
      .filter((compiled) => this.#matchSegments(compiled.segments, requestSegments, false) !== null)
      .map((compiled) => compiled.route.method);
  }

  #matchSegments(
    pattern: readonly string[],
    actual: readonly string[],
    decode = true,
  ): Record<string, string> | null {
    if (pattern.length !== actual.length) {
      return null;
    }

    const literalsMatch = pattern.every(
      (segment, index) => PARAM_PATTERN.test(segment) || segment === actual[index],
    );
    if (!literalsMatch) {
      return null;
    }

    const params: Record<string, string> = {};

    for (const [index, segment] of pattern.entries()) {
      const paramName = PARAM_PATTERN.exec(segment)?.[1];
      if (paramName !== undefined) {
        const value = actual[index] ?? "";
        params[paramName] = decode ? decodeParam(value) : value;
      }
    }

    return params;
  }
}
