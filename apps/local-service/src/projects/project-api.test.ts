import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CONTRACT_SCHEMA_VERSION,
  ProjectSnapshotV1Schema,
  StructuredErrorSchema,
  WebSocketEventV1Schema,
  type CommandEnvelopeV1,
  type ProjectSnapshotV1,
  type WebSocketEventV1,
} from "@opencut/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { z } from "zod";

// The editor's real client and response schemas, so these tests pin the shared contract.
import { SERVICE_ERROR_CODES as CLIENT_SERVICE_ERROR_CODES } from "../../../editor-web/src/api/errors.js";
import {
  ProjectListResponseSchema,
  ProjectSnapshotResponseSchema,
  SaveProjectResponseSchema,
} from "../../../editor-web/src/api/responses.js";
import { createServiceClient } from "../../../editor-web/src/api/service-client.js";
import type { LocalServiceHandle } from "../server.js";
import { EVENTS_PROTOCOL, SESSION_PROTOCOL_PREFIX } from "./event-stream.js";
import { startProjectService } from "./project-api.js";

interface JsonResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly json: unknown;
}

let dataRoot: string;
const handles: LocalServiceHandle[] = [];
const sockets: WebSocket[] = [];

async function start(): Promise<LocalServiceHandle> {
  const { handle } = await startProjectService({ dataRoot });
  handles.push(handle);
  return handle;
}

async function request(
  service: LocalServiceHandle,
  method: "GET" | "POST",
  path: string,
  options: { body?: unknown; key?: string | null; token?: string } = {},
): Promise<JsonResponse> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${options.token ?? service.sessionToken}`,
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (method === "POST" && options.key !== null) {
    headers["Idempotency-Key"] = options.key ?? globalThis.crypto.randomUUID();
  }
  const response = await fetch(`${service.origin}${path}`, {
    method,
    headers,
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    json: text === "" ? undefined : JSON.parse(text),
  };
}

function errorOf(response: JsonResponse) {
  return z.object({ error: StructuredErrorSchema }).strict().parse(response.json).error;
}

function snapshotOf(response: JsonResponse): ProjectSnapshotV1 {
  return ProjectSnapshotResponseSchema.parse(response.json).snapshot;
}

async function createProject(
  service: LocalServiceHandle,
  name = "Lesson",
): Promise<ProjectSnapshotV1> {
  const response = await request(service, "POST", "/api/projects", {
    body: { schemaVersion: CONTRACT_SCHEMA_VERSION, name, autosaveInactivityMs: 2_000 },
  });
  expect(response.status).toBe(201);
  return snapshotOf(response);
}

function captionEnvelope(snapshot: ProjectSnapshotV1, clipId: string): CommandEnvelopeV1 {
  return {
    id: `command-${clipId}`,
    idempotencyKey: `key-${clipId}`,
    expectedRevision: snapshot.revision,
    actor: "creator",
    command: {
      type: "add_clip",
      variantId: snapshot.activeVariantId,
      trackId: "track-caption-1",
      clip: {
        id: clipId,
        assetId: null,
        timelineStartUs: 0,
        timelineDurationUs: 1_500_000,
        sourceStartUs: 0,
        sourceDurationUs: 1_500_000,
        transform: null,
        gain: null,
        generatedContent: {
          type: "caption",
          text: "Welcome to the lesson",
          style: {
            fontFamily: "Inter",
            fontSizePx: 48,
            color: "#ffffff",
            backgroundColor: null,
            align: "center",
          },
        },
      },
    },
  };
}

function postCommand(service: LocalServiceHandle, envelope: CommandEnvelopeV1, projectId: string) {
  return request(service, "POST", `/api/projects/${projectId}/commands`, {
    body: { schemaVersion: CONTRACT_SCHEMA_VERSION, envelope },
    key: envelope.idempotencyKey,
  });
}

function historyBody(expectedRevision: number, idempotencyKey: string) {
  return { schemaVersion: CONTRACT_SCHEMA_VERSION, expectedRevision, idempotencyKey };
}

interface OpenedSocket {
  readonly socket: WebSocket;
  readonly events: WebSocketEventV1[];
  readonly closed: Promise<{ code: number; reason: string }>;
  nextEvent(): Promise<WebSocketEventV1>;
}

function openEvents(
  service: LocalServiceHandle,
  projectId: string,
  protocols: string[] = [EVENTS_PROTOCOL, `${SESSION_PROTOCOL_PREFIX}${service.sessionToken}`],
  origin?: string,
): Promise<OpenedSocket> {
  const url = `ws://${service.host}:${String(service.port)}/api/projects/${projectId}/events`;
  const socket = new WebSocket(url, protocols, origin === undefined ? {} : { origin });
  sockets.push(socket);
  const events: WebSocketEventV1[] = [];
  const waiters: ((event: WebSocketEventV1) => void)[] = [];
  socket.on("message", (data: Buffer) => {
    const event = WebSocketEventV1Schema.parse(JSON.parse(data.toString("utf8")));
    events.push(event);
    waiters.shift()?.(event);
  });
  const closed = new Promise<{ code: number; reason: string }>((resolve) =>
    socket.once("close", (code, reason) => resolve({ code, reason: reason.toString() })),
  );
  let consumed = 0;
  const opened: OpenedSocket = {
    socket,
    events,
    closed,
    nextEvent: () => {
      const ready = events[consumed];
      consumed += 1;
      if (ready !== undefined) return Promise.resolve(ready);
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
  return new Promise((resolve, reject) => {
    socket.once("open", () => resolve(opened));
    socket.once("unexpected-response", (_request, response) =>
      reject(new Error(`HTTP ${String(response.statusCode)}`)),
    );
    socket.once("error", reject);
  });
}

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), "opencut-project-api-"));
});

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.terminate();
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  await rm(dataRoot, { recursive: true, force: true });
});

describe("project REST routes", () => {
  it("creates, lists, loads, edits, undoes, redoes, and saves with the editor's response shapes", async () => {
    const service = await start();
    const created = await createProject(service, "Lesson One");
    const projectPath = `/api/projects/${created.projectId}`;

    const list = await request(service, "GET", "/api/projects");
    expect(ProjectListResponseSchema.parse(list.json).projects).toEqual([
      {
        projectId: created.projectId,
        name: "Lesson One",
        revision: 0,
        updatedAt: expect.any(String),
        assetCount: 0,
        durationUs: 0,
        coverAssetId: null,
      },
    ]);
    expect(snapshotOf(await request(service, "GET", projectPath))).toEqual(created);

    const edited = snapshotOf(
      await postCommand(service, captionEnvelope(created, "caption-a"), created.projectId),
    );
    expect(edited.revision).toBe(1);

    const undone = snapshotOf(
      await request(service, "POST", `${projectPath}/history/undo`, {
        body: historyBody(1, "undo-1"),
        key: "undo-1",
      }),
    );
    expect(undone).toMatchObject({ revision: 2, history: { cursor: 0 } });

    const redone = snapshotOf(
      await request(service, "POST", `${projectPath}/history/redo`, {
        body: historyBody(2, "redo-1"),
        key: "redo-1",
      }),
    );
    expect(redone).toMatchObject({ revision: 3, history: { cursor: 1 } });

    const saved = await request(service, "POST", `${projectPath}/save`, {
      body: historyBody(3, "save-1"),
      key: "save-1",
    });
    expect(SaveProjectResponseSchema.parse(saved.json)).toEqual({
      revision: 3,
      savedAt: expect.any(String),
    });
  });

  it("replays an idempotent retry without a second mutation", async () => {
    const service = await start();
    const created = await createProject(service);
    const envelope = captionEnvelope(created, "caption-a");

    const first = await postCommand(service, envelope, created.projectId);
    const retry = await postCommand(service, envelope, created.projectId);

    expect(retry.status).toBe(200);
    expect(retry.json).toEqual(first.json);
    expect(retry.headers.get("idempotent-replayed")).toBe("true");
    expect(first.headers.get("idempotent-replayed")).toBeNull();
    expect(
      snapshotOf(await request(service, "GET", `/api/projects/${created.projectId}`)).revision,
    ).toBe(1);

    const undoBody = historyBody(1, "undo-key");
    const path = `/api/projects/${created.projectId}/history/undo`;
    const undo = await request(service, "POST", path, { body: undoBody, key: "undo-key" });
    const undoRetry = await request(service, "POST", path, { body: undoBody, key: "undo-key" });
    expect(undoRetry.json).toEqual(undo.json);
    expect(
      snapshotOf(await request(service, "GET", `/api/projects/${created.projectId}`)).revision,
    ).toBe(2);
  });

  it("returns REVISION_CONFLICT, which the editor recognizes, for stale revisions", async () => {
    const service = await start();
    const created = await createProject(service);
    await postCommand(service, captionEnvelope(created, "caption-a"), created.projectId);

    const staleCommand = await postCommand(
      service,
      captionEnvelope(created, "caption-b"),
      created.projectId,
    );
    const staleUndo = await request(
      service,
      "POST",
      `/api/projects/${created.projectId}/history/undo`,
      {
        body: historyBody(0, "stale-undo"),
        key: "stale-undo",
      },
    );

    for (const response of [staleCommand, staleUndo]) {
      expect(response.status).toBe(409);
      expect(errorOf(response)).toMatchObject({
        code: CLIENT_SERVICE_ERROR_CODES.revisionConflict,
        currentRevision: 1,
      });
    }
  });

  it("requires a well-formed Idempotency-Key that matches the body key", async () => {
    const service = await start();
    const body = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      name: "Lesson",
      autosaveInactivityMs: 1_000,
    };

    const missing = await request(service, "POST", "/api/projects", { body, key: null });
    expect(missing.status).toBe(400);
    expect(errorOf(missing).code).toBe("IDEMPOTENCY_KEY_REQUIRED");

    const malformed = await request(service, "POST", "/api/projects", { body, key: "a b" });
    expect(errorOf(malformed).code).toBe("IDEMPOTENCY_KEY_INVALID");

    const created = await createProject(service);
    const mismatchedSave = await request(
      service,
      "POST",
      `/api/projects/${created.projectId}/save`,
      {
        body: historyBody(0, "body-key"),
        key: "header-key",
      },
    );
    const mismatchedCommand = await request(
      service,
      "POST",
      `/api/projects/${created.projectId}/commands`,
      {
        body: {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          envelope: captionEnvelope(created, "caption-a"),
        },
        key: "header-key",
      },
    );
    for (const mismatch of [mismatchedSave, mismatchedCommand]) {
      expect(mismatch.status).toBe(400);
      expect(errorOf(mismatch).code).toBe("IDEMPOTENCY_KEY_MISMATCH");
    }

    const preflight = await fetch(`${service.origin}/api/projects`, {
      method: "OPTIONS",
      headers: { Origin: service.origin, "Access-Control-Request-Method": "POST" },
    });
    expect(preflight.headers.get("access-control-allow-headers")).toContain("Idempotency-Key");
  });

  it("returns PROJECT_NOT_FOUND and NOTHING_TO_UNDO, and requires the session token", async () => {
    const service = await start();
    const missing = await request(service, "GET", "/api/projects/unknown-project");
    expect(missing.status).toBe(404);
    expect(errorOf(missing).code).toBe("PROJECT_NOT_FOUND");

    const created = await createProject(service);
    const nothing = await request(
      service,
      "POST",
      `/api/projects/${created.projectId}/history/undo`,
      {
        body: historyBody(0, "u"),
        key: "u",
      },
    );
    expect(nothing.status).toBe(409);
    expect(errorOf(nothing).code).toBe("NOTHING_TO_UNDO");

    const unauthenticated = await request(service, "GET", "/api/projects", { token: "wrong" });
    expect(unauthenticated.status).toBe(401);
  });

  it("works end to end with the editor's service client", async () => {
    const service = await start();
    const client = createServiceClient({
      baseUrl: service.origin,
      sessionToken: service.sessionToken,
    });

    const created = await client.createProject({
      name: "Client Lesson",
      autosaveInactivityMs: 1_000,
    });
    const edited = await client.applyCommand(
      created.projectId,
      captionEnvelope(created, "caption-a"),
    );
    const undone = await client.undo(created.projectId, {
      expectedRevision: edited.revision,
      idempotencyKey: "u1",
    });
    const redone = await client.redo(created.projectId, {
      expectedRevision: undone.revision,
      idempotencyKey: "r1",
    });
    const saved = await client.save(created.projectId, {
      expectedRevision: redone.revision,
      idempotencyKey: "s1",
    });

    expect(saved.revision).toBe(3);
    expect(await client.loadProject(created.projectId)).toEqual(redone);
    expect((await client.listProjects()).map((project) => project.projectId)).toEqual([
      created.projectId,
    ]);
    await expect(
      client.undo(created.projectId, { expectedRevision: 0, idempotencyKey: "u2" }),
    ).rejects.toMatchObject({ code: CLIENT_SERVICE_ERROR_CODES.revisionConflict, status: 409 });
  });

  it("moves a project to the trash, restores it, and deletes it through the client", async () => {
    const service = await start();
    const client = createServiceClient({
      baseUrl: service.origin,
      sessionToken: service.sessionToken,
    });
    const created = await client.createProject({ name: "Old Lesson", autosaveInactivityMs: 1_000 });

    await client.trashProject(created.projectId);
    await client.trashProject(created.projectId);
    expect(await client.listProjects()).toEqual([]);
    expect(await client.listTrash()).toEqual([
      expect.objectContaining({ projectId: created.projectId, name: "Old Lesson", exportCount: 0 }),
    ]);
    await expect(client.loadProject(created.projectId)).rejects.toMatchObject({ status: 404 });

    expect(await client.restoreProject(created.projectId)).toMatchObject({
      projectId: created.projectId,
      name: "Old Lesson",
    });
    await expect(client.deleteProjectPermanently(created.projectId)).rejects.toMatchObject({
      code: "PROJECT_BUSY",
      status: 409,
    });

    await client.trashProject(created.projectId);
    await client.deleteProjectPermanently(created.projectId);
    expect(await client.listTrash()).toEqual([]);
    await expect(client.restoreProject(created.projectId)).rejects.toMatchObject({ status: 404 });

    // The session token is required, as for every other route.
    const anonymous = await fetch(`${service.origin}/api/trash`);
    expect(anonymous.status).toBe(401);
  });
});

describe("project events WebSocket", () => {
  it("accepts the session subprotocol, echoes only the events protocol, and delivers committed events", async () => {
    const service = await start();
    const created = await createProject(service);
    const stream = await openEvents(service, created.projectId);
    expect(stream.socket.protocol).toBe(EVENTS_PROTOCOL);

    const envelope = captionEnvelope(created, "caption-a");
    const response = await postCommand(service, envelope, created.projectId);
    expect(response.status).toBe(200);

    const revisionEvent = await stream.nextEvent();
    expect(revisionEvent).toMatchObject({
      type: "project.revision_changed",
      projectId: created.projectId,
      payload: { revision: 1, commandId: envelope.id },
    });
    // The change is committed and readable when its event arrives.
    expect(
      snapshotOf(await request(service, "GET", `/api/projects/${created.projectId}`)).revision,
    ).toBe(1);
    expect(await stream.nextEvent()).toMatchObject({
      type: "preview.invalidated",
      payload: { variantId: created.activeVariantId, reasons: ["captions"] },
    });
    // The committed change starts the autosave countdown.
    expect(await stream.nextEvent()).toMatchObject({
      type: "project.autosave_changed",
      payload: { status: "pending", snapshotId: null, failureCode: null },
    });

    // A rejected command commits nothing and publishes nothing; the next event is the undo.
    await postCommand(service, captionEnvelope(created, "caption-stale"), created.projectId);
    await request(service, "POST", `/api/projects/${created.projectId}/history/undo`, {
      body: historyBody(1, "undo-1"),
      key: "undo-1",
    });
    expect(await stream.nextEvent()).toMatchObject({
      type: "project.revision_changed",
      payload: { revision: 2 },
    });
  });

  it("closes with 4401 for a missing or wrong session token", async () => {
    const service = await start();
    const created = await createProject(service);

    for (const protocols of [
      [EVENTS_PROTOCOL],
      [EVENTS_PROTOCOL, `${SESSION_PROTOCOL_PREFIX}wrong-token`],
    ]) {
      const stream = await openEvents(service, created.projectId, protocols);
      expect(await stream.closed).toEqual({ code: 4401, reason: expect.any(String) });
      expect(stream.events).toEqual([]);
    }
  });

  it("closes with 4404 for an unknown project after authentication", async () => {
    const service = await start();
    const stream = await openEvents(service, "unknown-project");
    expect((await stream.closed).code).toBe(4404);
  });

  it("rejects disallowed origins and handshakes without the events protocol at the HTTP level", async () => {
    const service = await start();
    const created = await createProject(service);
    const token = `${SESSION_PROTOCOL_PREFIX}${service.sessionToken}`;

    await expect(
      openEvents(service, created.projectId, [EVENTS_PROTOCOL, token], "http://evil.example"),
    ).rejects.toThrow("HTTP 403");
    await expect(openEvents(service, created.projectId, ["other.v1", token])).rejects.toThrow(
      "HTTP 400",
    );

    const allowed = await openEvents(
      service,
      created.projectId,
      [EVENTS_PROTOCOL, token],
      service.origin,
    );
    expect(allowed.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("closes subscribers with 1001 during shutdown", async () => {
    const service = await start();
    const created = await createProject(service);
    const stream = await openEvents(service, created.projectId);

    await service.close();
    expect((await stream.closed).code).toBe(1001);
  });
});

describe("create, edit, save, and reopen", () => {
  it("persists Project state and Edit History across a service restart", async () => {
    const first = await start();
    const created = await createProject(first, "Persistent Lesson");
    const edited = snapshotOf(
      await postCommand(first, captionEnvelope(created, "caption-a"), created.projectId),
    );
    const saved = await request(first, "POST", `/api/projects/${created.projectId}/save`, {
      body: historyBody(edited.revision, "save-1"),
      key: "save-1",
    });
    expect(saved.status).toBe(200);
    await first.close();
    handles.splice(handles.indexOf(first), 1);

    const second = await start();
    expect(second.sessionToken).not.toBe(first.sessionToken);

    const list = ProjectListResponseSchema.parse(
      (await request(second, "GET", "/api/projects")).json,
    );
    expect(list.projects).toEqual([
      expect.objectContaining({ projectId: created.projectId, revision: 1 }),
    ]);

    const reopened = snapshotOf(await request(second, "GET", `/api/projects/${created.projectId}`));
    expect(ProjectSnapshotV1Schema.parse(reopened)).toEqual(edited);

    // Edit History survives the restart, so undo and redo still work.
    const undone = snapshotOf(
      await request(second, "POST", `/api/projects/${created.projectId}/history/undo`, {
        body: historyBody(1, "undo-after-reopen"),
        key: "undo-after-reopen",
      }),
    );
    expect(undone.variants).toEqual(created.variants);
    const redone = snapshotOf(
      await request(second, "POST", `/api/projects/${created.projectId}/history/redo`, {
        body: historyBody(2, "redo-after-reopen"),
        key: "redo-after-reopen",
      }),
    );
    expect(redone.variants).toEqual(edited.variants);

    // A retried save from before the restart replays instead of saving again.
    const retriedSave = await request(second, "POST", `/api/projects/${created.projectId}/save`, {
      body: historyBody(edited.revision, "save-1"),
      key: "save-1",
    });
    expect(retriedSave.json).toEqual(saved.json);
  });
});
