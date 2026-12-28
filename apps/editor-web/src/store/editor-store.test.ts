import type { CommandEnvelopeV1, WebSocketEventV1 } from "@opencut/contracts";
import { describe, expect, it } from "vitest";

import { clientError } from "../api/errors.js";
import {
  buildSnapshot,
  createEventRecorder,
  FakeServiceClient,
  firstClipRef,
  sequentialIds,
} from "../test-support/fake-service.js";
import { canRedo, canUndo, createEditorStore, hasUnsavedChanges } from "./editor-store.js";

function setup() {
  const client = new FakeServiceClient(buildSnapshot());
  const recorder = createEventRecorder();
  const store = createEditorStore({
    client,
    connectEvents: recorder.connectEvents,
    createId: sequentialIds(),
    now: () => new Date("2025-01-01T00:00:00.000Z"),
  });
  return { client, recorder, store };
}

function deleteCommand(store: ReturnType<typeof setup>["store"]) {
  const snapshot = store.getState().project.snapshot;
  if (snapshot === null) throw new Error("No project open");
  const ref = firstClipRef(snapshot);
  return { type: "delete_clip" as const, variantId: snapshot.activeVariantId, ...ref };
}

function event(
  type: "project.revision_changed",
  revision: number,
  commandId: string,
): WebSocketEventV1;
function event(type: "preview.invalidated"): WebSocketEventV1;
function event(type: string, revision = 0, commandId = "c"): WebSocketEventV1 {
  const base = {
    schemaVersion: 1 as const,
    eventId: `e-${type}-${revision}`,
    projectId: "p",
    occurredAt: "2025-01-01T00:00:00.000Z",
  };
  return type === "preview.invalidated"
    ? { ...base, type, payload: { variantId: "v", reasons: ["clip_changed"] } }
    : { ...base, type: "project.revision_changed", payload: { revision, commandId } };
}

describe("editor store", () => {
  it("creates a project, exposes loading then ready state, and connects live events", async () => {
    const { store, recorder, client } = setup();
    const statuses: string[] = [];
    store.subscribe(() => statuses.push(store.getState().project.status));

    await store.createProject("  Fractions 101  ");

    expect(client.callsTo("createProject")[0]?.args[0]).toEqual({
      name: "Fractions 101",
      autosaveInactivityMs: 2000,
    });
    expect(statuses[0]).toBe("loading");
    const state = store.getState();
    expect(state.project.status).toBe("ready");
    expect(state.project.snapshot?.name).toBe("Fractions 101");
    expect(state.pendingOperations).toEqual([]);
    expect(hasUnsavedChanges(state)).toBe(false);
    expect(recorder.connections.map((connection) => connection.projectId)).toEqual([
      state.project.snapshot?.projectId,
    ]);
  });

  it("holds the snapshot immutably", async () => {
    const { store } = setup();
    await store.openProject("p");
    const snapshot = store.getState().project.snapshot;
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(Object.isFrozen(snapshot?.variants)).toBe(true);
  });

  it("reports open failures in project state", async () => {
    const { store, client } = setup();
    client.failNext.loadProject = clientError("network_unavailable", "Service is down.");

    await store.openProject("p");

    expect(store.getState().project).toMatchObject({
      status: "error",
      requestedProjectId: "p",
      error: { code: "network_unavailable" },
    });
  });

  it("sends commands against the current revision and serializes concurrent edits", async () => {
    const { store, client } = setup();
    await store.openProject("p");
    const command = deleteCommand(store);
    const startRevision = store.getState().project.snapshot?.revision ?? -1;

    const results = await Promise.all([
      store.dispatchCommand(command),
      store.dispatchCommand(command),
    ]);

    expect(results).toEqual([true, true]);
    const envelopes = client
      .callsTo("applyCommand")
      .map((call) => call.args[1] as CommandEnvelopeV1);
    expect(envelopes.map((envelope) => envelope.expectedRevision)).toEqual([
      startRevision,
      startRevision + 1,
    ]);
    expect(envelopes.every((envelope) => envelope.actor === "creator")).toBe(true);
    expect(new Set(envelopes.map((envelope) => envelope.idempotencyKey)).size).toBe(2);
    expect(store.getState().project.snapshot?.revision).toBe(startRevision + 2);
    expect(store.getState().pendingOperations).toEqual([]);
    expect(canUndo(store.getState())).toBe(true);
  });

  it("undoes and redoes through the service", async () => {
    const { store } = setup();
    await store.openProject("p");
    await store.dispatchCommand(deleteCommand(store));

    expect(await store.undo()).toBe(true);
    expect(store.getState().project.snapshot?.history.cursor).toBe(0);
    expect(canRedo(store.getState())).toBe(true);
    expect(await store.undo()).toBe(false);

    expect(await store.redo()).toBe(true);
    expect(store.getState().project.snapshot?.history.cursor).toBe(1);
  });

  it("reports revision conflicts and resyncs to the authoritative snapshot", async () => {
    const { store, client } = setup();
    await store.openProject("p");
    const latest = client.advanceExternally();

    expect(await store.dispatchCommand(deleteCommand(store))).toBe(false);

    expect(store.getState().lastError?.code).toBe("REVISION_CONFLICT");
    expect(store.getState().project.snapshot?.revision).toBe(latest.revision);
  });

  it("saves pessimistically and only confirms after the service responds", async () => {
    const { store, client } = setup();
    await store.openProject("p");
    await store.dispatchCommand(deleteCommand(store));
    expect(hasUnsavedChanges(store.getState())).toBe(true);

    let release = () => {};
    client.saveGate = new Promise((resolve) => {
      release = resolve;
    });
    const saving = store.save();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.getState().save.status).toBe("saving");
    expect(store.getState().pendingOperations.map((operation) => operation.kind)).toEqual(["save"]);

    release();
    expect(await saving).toBe(true);
    expect(store.getState().save).toMatchObject({
      status: "saved",
      lastSavedAt: "2025-01-01T00:00:05.000Z",
    });
    expect(hasUnsavedChanges(store.getState())).toBe(false);
  });

  it("marks failed saves without claiming the project was saved", async () => {
    const { store, client } = setup();
    await store.openProject("p");
    await store.dispatchCommand(deleteCommand(store));
    client.failNext.save = clientError("disk_full", "The disk is full.");

    expect(await store.save()).toBe(false);

    expect(store.getState().save.status).toBe("failed");
    expect(store.getState().lastError?.code).toBe("disk_full");
    expect(hasUnsavedChanges(store.getState())).toBe(true);
  });

  it("refetches on revisions made elsewhere but not on its own commands", async () => {
    const { store, recorder, client } = setup();
    await store.openProject("p");
    const handlers = recorder.connections[0]?.handlers;
    if (handlers === undefined) throw new Error("Events were not connected");

    // The service publishes this client's own revision before the HTTP response arrives.
    client.beforeApplyResponse = (envelope, revision) =>
      handlers.onEvent(event("project.revision_changed", revision, envelope.id));
    await store.dispatchCommand(deleteCommand(store));
    expect(client.callsTo("loadProject")).toHaveLength(1);

    const external = client.advanceExternally();
    handlers.onEvent(event("project.revision_changed", external.revision, "someone-else"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(client.callsTo("loadProject")).toHaveLength(2);
    expect(store.getState().project.snapshot?.revision).toBe(external.revision);
  });

  it("tracks connection status and preview invalidations from events", async () => {
    const { store, recorder } = setup();
    await store.openProject("p");
    const handlers = recorder.connections[0]?.handlers;
    const epoch = store.getState().previewEpoch;

    handlers?.onStatusChange("reconnecting");
    handlers?.onEvent(event("preview.invalidated"));

    expect(store.getState().connection).toBe("reconnecting");
    expect(store.getState().previewEpoch).toBe(epoch + 1);
  });

  it("tracks autosave status events and keeps the last autosaved snapshot", async () => {
    const { store, recorder } = setup();
    await store.openProject("p");
    const handlers = recorder.connections[0]?.handlers;
    if (handlers === undefined) throw new Error("Events were not connected");
    const autosaveEvent = (
      status: "pending" | "saving" | "saved" | "failed",
      snapshotId: string | null,
      failureCode: string | null,
    ): WebSocketEventV1 => ({
      schemaVersion: 1,
      eventId: `e-autosave-${status}`,
      projectId: "p",
      occurredAt: "2025-01-01T00:00:00.000Z",
      type: "project.autosave_changed",
      payload: { status, snapshotId, failureCode },
    });

    expect(store.getState().autosave).toEqual({
      status: "idle",
      snapshotId: null,
      failureCode: null,
    });
    handlers.onEvent(autosaveEvent("saved", "snap-1", null));
    handlers.onEvent(autosaveEvent("pending", null, null));
    expect(store.getState().autosave).toEqual({
      status: "pending",
      snapshotId: "snap-1",
      failureCode: null,
    });
    handlers.onEvent(autosaveEvent("failed", null, "STORAGE_FULL"));
    expect(store.getState().autosave).toEqual({
      status: "failed",
      snapshotId: "snap-1",
      failureCode: "STORAGE_FULL",
    });

    store.closeProject();
    expect(store.getState().autosave.status).toBe("idle");
  });

  it("clamps the playhead and prunes selection to clips that still exist", async () => {
    const { store } = setup();
    await store.openProject("p");
    const snapshot = store.getState().project.snapshot;
    if (snapshot === null) throw new Error("No project open");
    const ref = firstClipRef(snapshot);

    store.setPlayhead(99_000_000);
    expect(store.getState().playheadUs).toBe(2_000_000);
    store.setPlayhead(-5);
    expect(store.getState().playheadUs).toBe(0);

    store.setSelection([ref, { trackId: ref.trackId, clipId: "missing" }]);
    expect(store.getState().selection.clips).toEqual([ref]);
  });

  it("stops live events and discards late responses after closing", async () => {
    const { store, recorder } = setup();
    await store.openProject("p");
    store.closeProject();

    expect(recorder.connections[0]?.stopped).toBe(true);
    expect(store.getState().project.status).toBe("idle");
    expect(store.getState().project.snapshot).toBeNull();
  });
});
