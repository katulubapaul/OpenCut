import { ProjectSnapshotV1Schema, type CommandEnvelopeV1 } from "@opencut/contracts";
import { describe, expect, it, vi } from "vitest";

import { buildSnapshot } from "../test-support/fake-service.js";
import { ServiceError } from "./errors.js";
import { createServiceClient, EVENTS_PROTOCOL, SESSION_PROTOCOL_PREFIX } from "./service-client.js";

const TOKEN = "session-token-0123456789abcdef";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function setup(respond: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
    respond(String(input), init ?? {}),
  );
  const client = createServiceClient({
    baseUrl: "http://127.0.0.1:4310",
    sessionToken: TOKEN,
    fetch: fetchMock as unknown as typeof fetch,
    createId: () => "generated-key",
  });
  return { client, fetchMock };
}

function headersOf(init: RequestInit): Record<string, string> {
  return init.headers as Record<string, string>;
}

describe("service client", () => {
  it("loads Bundled Font files from the public font route, without the session token", async () => {
    const { client, fetchMock } = setup(
      (url) =>
        new Response(url.endsWith("Inter.ttf") ? new Uint8Array([1, 2, 3]) : null, {
          status: url.endsWith("Inter.ttf") ? 200 : 404,
        }),
    );
    expect(new Uint8Array(await client.getFontFile("Inter.ttf"))).toEqual(
      new Uint8Array([1, 2, 3]),
    );
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("http://127.0.0.1:4310/api/fonts/Inter.ttf");
    expect(headersOf(init ?? {})).toBeUndefined();
    await expect(client.getFontFile("../secret")).rejects.toMatchObject({
      message: "The font could not be loaded.",
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe("http://127.0.0.1:4310/api/fonts/..%2Fsecret");
  });

  it("fixture snapshots satisfy the project contract", () => {
    expect(ProjectSnapshotV1Schema.safeParse(buildSnapshot()).success).toBe(true);
  });

  it("creates a project with the session token, an idempotency key, and a versioned body", async () => {
    const snapshot = buildSnapshot("Fractions 101");
    const { client, fetchMock } = setup(() => jsonResponse({ snapshot }, 201));

    const created = await client.createProject({
      name: "Fractions 101",
      autosaveInactivityMs: 2000,
    });

    expect(created).toEqual(snapshot);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("http://127.0.0.1:4310/api/projects");
    expect(init?.method).toBe("POST");
    expect(init?.credentials).toBe("omit");
    expect(headersOf(init ?? {})).toMatchObject({
      Authorization: `Bearer ${TOKEN}`,
      "Content-Type": "application/json",
      "Idempotency-Key": "generated-key",
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      schemaVersion: 1,
      name: "Fractions 101",
      autosaveInactivityMs: 2000,
    });
  });

  it("posts commands to an encoded project path using the envelope idempotency key", async () => {
    const snapshot = buildSnapshot();
    const { client, fetchMock } = setup(() => jsonResponse({ snapshot }));
    const envelope: CommandEnvelopeV1 = {
      id: "command-1",
      idempotencyKey: "command-key-1",
      expectedRevision: 0,
      actor: "creator",
      command: { type: "delete_clip", variantId: "v1", trackId: "t1", clipId: "clip-a" },
    };

    await client.applyCommand("project/../1", envelope);

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("http://127.0.0.1:4310/api/projects/project%2F..%2F1/commands");
    expect(headersOf(init ?? {})["Idempotency-Key"]).toBe("command-key-1");
    expect(JSON.parse(String(init?.body))).toEqual({ schemaVersion: 1, envelope });
  });

  it("sends undo and redo with the expected revision", async () => {
    const snapshot = buildSnapshot();
    const { client, fetchMock } = setup(() => jsonResponse({ snapshot }));

    await client.undo("p1", { expectedRevision: 4, idempotencyKey: "undo-key" });
    await client.redo("p1", { expectedRevision: 5, idempotencyKey: "redo-key" });

    expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([
      "http://127.0.0.1:4310/api/projects/p1/history/undo",
      "http://127.0.0.1:4310/api/projects/p1/history/redo",
    ]);
    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      schemaVersion: 1,
      expectedRevision: 4,
      idempotencyKey: "undo-key",
    });
  });

  it("imports assets with the body idempotency key and validates the per-file response", async () => {
    const response = {
      revision: 0,
      accepted: [],
      rejected: [
        {
          index: 0,
          displayName: "notes.xyz",
          code: "MEDIA_UNSUPPORTED_INPUT",
          message: "The media file is corrupt or uses a format OpenCut cannot decode.",
          details: null,
        },
      ],
    };
    const { client, fetchMock } = setup(() => jsonResponse(response));

    const result = await client.importAssets("p1", {
      sourceUris: ["C:\\media\\notes.xyz"],
      idempotencyKey: "import-key",
    });

    expect(result).toEqual(response);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe("http://127.0.0.1:4310/api/projects/p1/assets");
    expect(headersOf(init ?? {})["Idempotency-Key"]).toBe("import-key");
    expect(JSON.parse(String(init?.body))).toEqual({
      schemaVersion: 1,
      sourceUris: ["C:\\media\\notes.xyz"],
      idempotencyKey: "import-key",
    });
  });

  it("does not attach an idempotency key or body to reads", async () => {
    const { client, fetchMock } = setup(() => jsonResponse({ projects: [] }));
    await client.listProjects();
    const init = fetchMock.mock.calls[0]?.[1] ?? {};
    expect(init.method).toBe("GET");
    expect(init.body).toBeNull();
    expect(headersOf(init)["Idempotency-Key"]).toBeUndefined();
    expect(headersOf(init).Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("surfaces structured service errors with code, status, and current revision", async () => {
    const { client } = setup(() =>
      jsonResponse(
        {
          error: {
            code: "REVISION_CONFLICT",
            message: "The project changed.",
            details: null,
            currentRevision: 7,
          },
        },
        409,
      ),
    );

    const error = await client.loadProject("p1").catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ServiceError);
    expect(error).toMatchObject({ code: "REVISION_CONFLICT", status: 409, currentRevision: 7 });
  });

  it("replaces unstructured error bodies with a generic HTTP error", async () => {
    const { client } = setup(() => new Response("<html>stack trace</html>", { status: 500 }));
    await expect(client.loadProject("p1")).rejects.toMatchObject({ code: "http_500", status: 500 });
  });

  it("rejects responses that do not match the contract", async () => {
    const { client } = setup(() => jsonResponse({ snapshot: { projectId: "p1" } }));
    await expect(client.loadProject("p1")).rejects.toMatchObject({ code: "invalid_response" });
  });

  it("reports network failures without leaking the underlying exception", async () => {
    const { client } = setup(() => {
      throw new TypeError("Failed to fetch secret-host");
    });
    const error = await client.listProjects().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "network_unavailable" });
    expect((error as Error).message).not.toContain("secret-host");
  });

  it("validates requests before sending them", async () => {
    const { client, fetchMock } = setup(() => jsonResponse({}));
    await expect(
      client.createProject({ name: "", autosaveInactivityMs: 2000 }),
    ).rejects.toMatchObject({
      code: "invalid_request",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("builds a WebSocket endpoint that carries the token as a subprotocol", () => {
    const { client } = setup(() => jsonResponse({}));
    expect(client.eventsEndpoint("p 1")).toEqual({
      url: "ws://127.0.0.1:4310/api/projects/p%201/events",
      protocols: [EVENTS_PROTOCOL, `${SESSION_PROTOCOL_PREFIX}${TOKEN}`],
    });
  });
});
