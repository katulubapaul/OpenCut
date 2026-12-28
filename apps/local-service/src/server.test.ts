import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONTRACT_SCHEMA_VERSION,
  CreateProjectRequestV1Schema,
  StructuredErrorSchema,
} from "@opencut/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

import { ServiceError } from "./errors.js";
import { projectDirectoryPathsFor, resolvePathWithinRoot } from "./paths.js";
import { defineRoute } from "./router.js";
import { LoopbackBindingError } from "./security.js";
import {
  startLocalService,
  type LocalServiceContext,
  type LocalServiceHandle,
  type LocalServiceOptions,
  type LocalServiceRoute,
} from "./server.js";

interface HttpResult {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly json: unknown;
}

interface SendOptions {
  readonly method?: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}

function send(service: LocalServiceHandle, options: SendOptions): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: service.host,
        port: service.port,
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers ?? {},
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            json: text === "" ? undefined : JSON.parse(text),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(options.body);
  });
}

function authorized(
  service: LocalServiceHandle,
  headers: Record<string, string> = {},
): Record<string, string> {
  return { Authorization: `Bearer ${service.sessionToken}`, ...headers };
}

function postJson(
  service: LocalServiceHandle,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  return send(service, {
    method: "POST",
    path,
    headers: authorized(service, { "Content-Type": "application/json", ...headers }),
    body: JSON.stringify(body),
  });
}

function errorCode(result: HttpResult): string {
  const parsed = z.object({ error: StructuredErrorSchema }).strict().parse(result.json);
  return parsed.error.code;
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function testRoutes(): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/test/ping",
      handler: () => ({ status: 200, body: { pong: true } }),
    }),
    defineRoute<LocalServiceContext, z.infer<typeof CreateProjectRequestV1Schema>>({
      method: "POST",
      path: "/api/test/projects",
      bodySchema: CreateProjectRequestV1Schema,
      handler: ({ body }) => ({ status: 201, body: { name: body.name } }),
    }),
    defineRoute<LocalServiceContext, { path: string }>({
      method: "POST",
      path: "/api/test/projects/:projectId/resolve",
      bodySchema: z.object({ path: z.string() }).strict(),
      handler: async ({ body, params, services }) => {
        const { projectRoot } = projectDirectoryPathsFor(
          services.storage.paths,
          params.projectId ?? "",
        );
        return {
          status: 200,
          body: { resolved: await resolvePathWithinRoot(projectRoot, body.path) },
        };
      },
    }),
    defineRoute<LocalServiceContext>({
      method: "POST",
      path: "/api/test/crash",
      handler: () => {
        throw new Error("secret internal detail");
      },
    }),
    defineRoute<LocalServiceContext>({
      method: "POST",
      path: "/api/test/conflict",
      handler: () => {
        throw new ServiceError(409, "REVISION_CONFLICT", "The project changed.", {
          currentRevision: 7,
        });
      },
    }),
  ];
}

let dataRoot: string;
const services: LocalServiceHandle[] = [];

async function start(options: Partial<LocalServiceOptions> = {}): Promise<LocalServiceHandle> {
  const service = await startLocalService({ dataRoot, routes: testRoutes, ...options });
  services.push(service);
  return service;
}

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), "opencut-service-"));
});

afterEach(async () => {
  await Promise.all(services.splice(0).map((service) => service.close()));
  await rm(dataRoot, { recursive: true, force: true });
});

describe("loopback binding", () => {
  it("binds to 127.0.0.1 by default", async () => {
    const service = await start();
    const address = service.httpServer.address();
    expect(address).toMatchObject({ address: "127.0.0.1", port: service.port });
    expect(service.origin).toBe(`http://127.0.0.1:${service.port}`);
  });

  it("binds to ::1 when requested and IPv6 loopback is available", async () => {
    let service: LocalServiceHandle;
    try {
      service = await start({ host: "::1" });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EADDRNOTAVAIL" || code === "EAFNOSUPPORT") {
        return;
      }
      throw error;
    }
    expect(service.httpServer.address()).toMatchObject({ address: "::1" });
    expect((await send(service, { path: "/api/health" })).status).toBe(200);
  });

  it("refuses wildcard, LAN, and hostname bind addresses", async () => {
    for (const host of ["0.0.0.0", "::", "localhost", "192.168.0.10"]) {
      await expect(startLocalService({ dataRoot, host })).rejects.toThrow(LoopbackBindingError);
    }
  });
});

describe("session token", () => {
  it("allows the public health check without a token", async () => {
    const service = await start();
    const result = await send(service, { path: "/api/health" });
    expect(result.status).toBe(200);
    expect(result.json).toEqual({ status: "ok" });
  });

  it("requires the launch token on session routes and mutating requests", async () => {
    const service = await start();
    const body = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      name: "Lesson",
      autosaveInactivityMs: 1000,
    };

    const missing = await send(service, { path: "/api/test/ping" });
    expect(missing.status).toBe(401);
    expect(errorCode(missing)).toBe("SESSION_TOKEN_REQUIRED");

    const unauthenticatedPost = await send(service, {
      method: "POST",
      path: "/api/test/projects",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(unauthenticatedPost.status).toBe(401);

    const wrong = await postJson(service, "/api/test/projects", body, {
      Authorization: "Bearer not-the-token",
    });
    expect(wrong.status).toBe(401);
    expect(errorCode(wrong)).toBe("SESSION_TOKEN_INVALID");

    const ok = await postJson(service, "/api/test/projects", body);
    expect(ok.status).toBe(201);
    expect(ok.json).toEqual({ name: "Lesson" });
  });

  it("generates a new token for each launch and rejects tokens from other launches", async () => {
    const first = await start();
    const second = await start();
    expect(first.sessionToken).not.toBe(second.sessionToken);

    const crossLaunch = await send(second, { path: "/api/test/ping", headers: authorized(first) });
    expect(crossLaunch.status).toBe(401);
    expect(errorCode(crossLaunch)).toBe("SESSION_TOKEN_INVALID");
  });

  it("rejects public mutating routes at definition time", () => {
    expect(() =>
      defineRoute<LocalServiceContext>({
        method: "POST",
        path: "/api/x",
        auth: "public",
        handler: () => ({ status: 204 }),
      }),
    ).toThrow(TypeError);
  });
});

describe("origin and host validation", () => {
  it("rejects disallowed browser origins even with a valid token", async () => {
    const service = await start();
    for (const origin of ["http://evil.example", "null", "http://127.0.0.1:1"]) {
      const result = await send(service, {
        path: "/api/test/ping",
        headers: authorized(service, { Origin: origin }),
      });
      expect(result.status).toBe(403);
      expect(errorCode(result)).toBe("ORIGIN_NOT_ALLOWED");
      expect(result.headers["access-control-allow-origin"]).toBeUndefined();
    }
  });

  it("allows the service origin and configured loopback origins with CORS headers", async () => {
    const service = await start({ allowedOrigins: ["http://localhost:5173"] });

    for (const origin of [service.origin, "http://localhost:5173"]) {
      const result = await send(service, {
        path: "/api/test/ping",
        headers: authorized(service, { Origin: origin }),
      });
      expect(result.status).toBe(200);
      expect(result.headers["access-control-allow-origin"]).toBe(origin);
    }

    const preflight = await send(service, {
      method: "OPTIONS",
      path: "/api/test/projects",
      headers: { Origin: "http://localhost:5173", "Access-Control-Request-Method": "POST" },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers["access-control-allow-methods"]).toContain("POST");
    expect(preflight.headers["access-control-allow-headers"]).toContain("Authorization");

    const badPreflight = await send(service, {
      method: "OPTIONS",
      path: "/api/test/projects",
      headers: { Origin: "http://evil.example", "Access-Control-Request-Method": "POST" },
    });
    expect(badPreflight.status).toBe(403);
  });

  it("refuses non-loopback origins in configuration", async () => {
    await expect(
      startLocalService({ dataRoot, allowedOrigins: ["https://example.com"] }),
    ).rejects.toThrow(TypeError);
  });

  it("rejects Host headers that do not name the loopback service (DNS rebinding)", async () => {
    const service = await start();
    const result = await send(service, {
      path: "/api/test/ping",
      headers: authorized(service, { Host: `evil.example:${service.port}` }),
    });
    expect(result.status).toBe(400);
    expect(errorCode(result)).toBe("INVALID_HOST");
  });
});

describe("structured errors and request schemas", () => {
  it("returns the contract error shape for unknown routes and methods", async () => {
    const service = await start();

    const notFound = await send(service, { path: "/api/nope", headers: authorized(service) });
    expect(notFound.status).toBe(404);
    expect(notFound.json).toEqual({
      error: {
        code: "NOT_FOUND",
        message: expect.any(String),
        details: null,
        currentRevision: null,
      },
    });

    const wrongMethod = await send(service, {
      method: "DELETE",
      path: "/api/test/ping",
      headers: authorized(service),
    });
    expect(wrongMethod.status).toBe(405);
    expect(errorCode(wrongMethod)).toBe("METHOD_NOT_ALLOWED");
    expect(wrongMethod.headers.allow).toContain("GET");
  });

  it("validates bodies against versioned contract schemas without echoing values", async () => {
    const service = await start();
    const result = await postJson(service, "/api/test/projects", {
      schemaVersion: 99,
      name: "sk-live-SECRET-VALUE",
      autosaveInactivityMs: -1,
    });

    expect(result.status).toBe(400);
    expect(errorCode(result)).toBe("INVALID_REQUEST");
    const serialized = JSON.stringify(result.json);
    expect(serialized).toContain("schemaVersion");
    expect(serialized).toContain("autosaveInactivityMs");
    expect(serialized).not.toContain("SECRET-VALUE");
  });

  it("rejects malformed JSON, non-JSON content types, and oversized bodies", async () => {
    const service = await start({ bodyLimitBytes: 64 });

    const badJson = await send(service, {
      method: "POST",
      path: "/api/test/projects",
      headers: authorized(service, { "Content-Type": "application/json" }),
      body: "{not json",
    });
    expect(errorCode(badJson)).toBe("INVALID_JSON");

    const form = await send(service, {
      method: "POST",
      path: "/api/test/projects",
      headers: authorized(service, { "Content-Type": "application/x-www-form-urlencoded" }),
      body: "name=x",
    });
    expect(form.status).toBe(415);
    expect(errorCode(form)).toBe("UNSUPPORTED_MEDIA_TYPE");

    const large = await postJson(service, "/api/test/projects", { name: "x".repeat(200) });
    expect(large.status).toBe(413);
    expect(errorCode(large)).toBe("PAYLOAD_TOO_LARGE");
  });

  it("hides unexpected error details and preserves domain error revisions", async () => {
    const service = await start();

    const crash = await send(service, {
      method: "POST",
      path: "/api/test/crash",
      headers: authorized(service),
    });
    expect(crash.status).toBe(500);
    expect(errorCode(crash)).toBe("INTERNAL_ERROR");
    expect(JSON.stringify(crash.json)).not.toContain("secret internal detail");

    const conflict = await send(service, {
      method: "POST",
      path: "/api/test/conflict",
      headers: authorized(service),
    });
    expect(conflict.status).toBe(409);
    expect(conflict.json).toMatchObject({
      error: { code: "REVISION_CONFLICT", currentRevision: 7 },
    });
  });
});

describe("path canonicalization at the API boundary", () => {
  it("rejects traversal in path parameters", async () => {
    const service = await start();
    for (const projectId of ["..%2F..%2Fetc", "..", "a%5Cb", "%E0%A4%A"]) {
      const result = await postJson(service, `/api/test/projects/${projectId}/resolve`, {
        path: "x",
      });
      expect(result.status).toBe(400);
      expect(errorCode(result)).toBe("INVALID_PATH_PARAMETER");
    }
  });

  it("resolves body paths inside the project root and rejects escapes", async () => {
    const service = await start();
    const { projectRoot } = projectDirectoryPathsFor(service.storage.paths, "p1");

    const inside = await postJson(service, "/api/test/projects/p1/resolve", {
      path: "renders/out.mp4",
    });
    expect(inside.status).toBe(200);
    expect((inside.json as { resolved: string }).resolved.toLowerCase()).toContain(
      join("p1", "renders", "out.mp4").toLowerCase(),
    );
    expect(projectRoot).toContain("p1");

    for (const path of ["../p2/secret", "../../opencut.sqlite", join(dataRoot, "opencut.sqlite")]) {
      const result = await postJson(service, "/api/test/projects/p1/resolve", { path });
      expect(result.status).toBe(403);
      expect(errorCode(result)).toBe("PATH_OUTSIDE_ALLOWED_ROOT");
    }
  });
});

describe("graceful shutdown", () => {
  it("finishes in-flight requests, closes idle sockets, runs hooks, and closes the database", async () => {
    const entered = deferred();
    const release = deferred();
    const hookCalls: string[] = [];

    const service = await start({
      routes: (context) => {
        context.registerShutdownHook(() => {
          hookCalls.push("first");
        });
        context.registerShutdownHook(() => {
          hookCalls.push("second");
        });
        return [
          defineRoute<LocalServiceContext>({
            method: "GET",
            path: "/api/test/slow",
            handler: async () => {
              entered.resolve();
              await release.promise;
              return { status: 200, body: { done: true } };
            },
          }),
        ];
      },
    });

    // An idle keep-alive connection that must not hold shutdown open.
    const idle = connect({ host: service.host, port: service.port });
    const idleClosed = new Promise<void>((resolve) => idle.once("close", () => resolve()));
    await new Promise<void>((resolve) => idle.once("connect", () => resolve()));

    const slow = send(service, { path: "/api/test/slow", headers: authorized(service) });
    await entered.promise;

    const closing = service.close();
    expect(service.isShuttingDown()).toBe(true);
    release.resolve();

    const result = await slow;
    expect(result.status).toBe(200);
    expect(result.headers.connection).toBe("close");

    await closing;
    await idleClosed;
    await expect(service.close()).resolves.toBeUndefined();

    expect(hookCalls).toEqual(["second", "first"]);
    expect(service.httpServer.listening).toBe(false);
    expect(() => service.storage.database.exec("SELECT 1")).toThrow();
    await expect(send(service, { path: "/api/health" })).rejects.toMatchObject({
      code: "ECONNREFUSED",
    });
  });

  it("aborts and destroys requests that outlive the shutdown timeout", async () => {
    const entered = deferred();
    let abortedSignal: AbortSignal | undefined;

    const service = await start({
      shutdownTimeoutMs: 50,
      routes: () => [
        defineRoute<LocalServiceContext>({
          method: "GET",
          path: "/api/test/hang",
          handler: async ({ signal }) => {
            abortedSignal = signal;
            entered.resolve();
            await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
            return { status: 200 };
          },
        }),
      ],
    });

    const hanging = send(service, { path: "/api/test/hang", headers: authorized(service) });
    await entered.promise;

    await service.close();
    await expect(hanging).rejects.toThrow();
    expect(abortedSignal?.aborted).toBe(true);
  });
});
