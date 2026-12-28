import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

import { SERVICE_ERROR_CODES, ServiceError } from "./errors.js";

/** Addresses the service may bind to. Hostnames are rejected so DNS cannot widen the bind. */
export const LOOPBACK_BIND_HOSTS = ["127.0.0.1", "::1"] as const;
export type LoopbackBindHost = (typeof LOOPBACK_BIND_HOSTS)[number];

const SESSION_TOKEN_BYTES = 32;
const LOOPBACK_HOSTNAMES = new Set(["127.0.0.1", "[::1]", "localhost"]);

export class LoopbackBindingError extends Error {
  public constructor(host: string) {
    super(
      `The local service may bind only to ${LOOPBACK_BIND_HOSTS.join(" or ")}; received "${host}".`,
    );
    this.name = "LoopbackBindingError";
  }
}

export function assertLoopbackBindHost(host: string): asserts host is LoopbackBindHost {
  if (!(LOOPBACK_BIND_HOSTS as readonly string[]).includes(host)) {
    throw new LoopbackBindingError(host);
  }
}

/** True for IPv4 127.0.0.0/8, IPv6 ::1, and IPv4-mapped IPv6 loopback addresses. */
export function isLoopbackAddress(address: string | undefined): boolean {
  if (address === undefined) {
    return false;
  }

  const normalized = address.toLowerCase();
  const ipv4 = normalized.startsWith("::ffff:") ? normalized.slice("::ffff:".length) : normalized;

  if (isIP(ipv4) === 4) {
    return ipv4.startsWith("127.");
  }

  return normalized === "::1" || normalized === "0:0:0:0:0:0:0:1";
}

/** Generates a 256-bit, URL-safe session token. A new token is created for every launch. */
export function generateSessionToken(): string {
  return randomBytes(SESSION_TOKEN_BYTES).toString("base64url");
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/** Constant-time comparison that does not leak token length. */
export function sessionTokensMatch(expected: string, candidate: string): boolean {
  return timingSafeEqual(digest(expected), digest(candidate));
}

/**
 * Extracts a bearer token from an Authorization header value.
 * Returns null when the header is absent and undefined when it is malformed.
 */
export function parseBearerToken(header: string | undefined): string | null | undefined {
  if (header === undefined) {
    return null;
  }

  const match = /^Bearer ([A-Za-z0-9_-]+)$/.exec(header.trim());
  return match?.[1];
}

export function verifySessionToken(
  expected: string,
  authorizationHeader: string | undefined,
): void {
  const token = parseBearerToken(authorizationHeader);

  if (token === null) {
    throw new ServiceError(
      401,
      SERVICE_ERROR_CODES.sessionTokenRequired,
      "This request requires the launch session token.",
      { headers: { "WWW-Authenticate": 'Bearer realm="opencut"' } },
    );
  }

  if (token === undefined || !sessionTokensMatch(expected, token)) {
    throw new ServiceError(
      401,
      SERVICE_ERROR_CODES.sessionTokenInvalid,
      "The session token is invalid.",
      {
        headers: { "WWW-Authenticate": 'Bearer realm="opencut", error="invalid_token"' },
      },
    );
  }
}

/**
 * Normalizes a configured browser origin and confirms it points at a loopback HTTP host.
 * Throws a TypeError for configuration mistakes.
 */
export function normalizeAllowedOrigin(origin: string): string {
  let url: URL;

  try {
    url = new URL(origin);
  } catch {
    throw new TypeError(`Allowed origin "${origin}" is not a valid URL.`);
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new TypeError(`Allowed origin "${origin}" must use http or https.`);
  }

  if (!LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase())) {
    throw new TypeError(`Allowed origin "${origin}" must use a loopback host.`);
  }

  if ((url.pathname !== "/" && url.pathname !== "") || url.search !== "" || url.hash !== "") {
    throw new TypeError(`Allowed origin "${origin}" must not include a path, query, or fragment.`);
  }

  if (url.username !== "" || url.password !== "") {
    throw new TypeError(`Allowed origin "${origin}" must not include credentials.`);
  }

  return url.origin;
}

/** Origins served by the local service itself on the bound port. */
export function selfOrigins(host: LoopbackBindHost, port: number): string[] {
  const literal = host === "::1" ? "[::1]" : host;
  return [`http://${literal}:${port}`, `http://localhost:${port}`];
}

/** Host header values accepted for the bound port. Rejecting others blocks DNS rebinding. */
export function allowedHostHeaders(host: LoopbackBindHost, port: number): Set<string> {
  const literal = host === "::1" ? "[::1]" : host;
  return new Set([`${literal}:${port}`, `localhost:${port}`]);
}

export interface RequestOriginPolicy {
  readonly allowedOrigins: ReadonlySet<string>;
  readonly allowedHosts: ReadonlySet<string>;
}

export function verifyHostHeader(
  policy: RequestOriginPolicy,
  hostHeader: string | undefined,
): void {
  if (hostHeader === undefined || !policy.allowedHosts.has(hostHeader.toLowerCase())) {
    throw new ServiceError(
      400,
      SERVICE_ERROR_CODES.invalidHost,
      "The request Host header is not allowed.",
    );
  }
}

/**
 * Browsers always send Origin on cross-origin and mutating requests. A request without
 * Origin comes from a non-browser client and still needs the session token.
 * Returns the accepted origin, or null when none was sent.
 */
export function verifyOrigin(
  policy: RequestOriginPolicy,
  originHeader: string | undefined,
): string | null {
  if (originHeader === undefined) {
    return null;
  }

  if (!policy.allowedOrigins.has(originHeader)) {
    throw new ServiceError(
      403,
      SERVICE_ERROR_CODES.originNotAllowed,
      "The request origin is not allowed.",
    );
  }

  return originHeader;
}

export function verifyRemoteAddress(remoteAddress: string | undefined): void {
  if (!isLoopbackAddress(remoteAddress)) {
    throw new ServiceError(
      403,
      SERVICE_ERROR_CODES.remoteAddressForbidden,
      "The local service accepts requests only from this computer.",
    );
  }
}
