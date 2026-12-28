import type { CommandEnvelopeV1, EditCommandV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { describe, expect, it } from "vitest";

import { SERVICE_ERROR_CODES, ServiceError } from "../api/errors.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { canRedo, canUndo, createEditorStore, hasUnsavedChanges } from "./editor-store.js";

/** clip-a on video-1 from 0 to 2 s of a 10 s video. */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("optimistic").named("Lesson");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 10_000_000 },
  });
  builder.withTrack("video", { id: "video-1" });
  builder.withClip("video-1", "lecture", {
    id: "clip-a",
    timelineStartUs: 0,
    timelineDurationUs: 2_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 2_000_000,
  });
  return builder.build();
}

function gate() {
  let open: () => void = () => undefined;
  const promise = new Promise<void>((resolve) => (open = resolve));
  return { promise, open };
}

async function setup(applyEdits = true) {
  const snapshot = lesson();
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = applyEdits;
  const store = createEditorStore({ client, createId: sequentialIds("o") });
  await store.openProject(snapshot.projectId);
  const variantId = snapshot.activeVariantId;
  const move = (timelineStartUs: number): EditCommandV1 => ({
    type: "move_clip",
    variantId,
    sourceTrackId: "video-1",
    targetTrackId: "video-1",
    clipId: "clip-a",
    timelineStartUs,
  });
  const clipStart = () =>
    store.getState().project.snapshot?.variants[variantId]?.tracks[0]?.clips[0]?.timelineStartUs;
  return { client, store, move, clipStart, variantId };
}

function envelopes(client: FakeServiceClient): CommandEnvelopeV1[] {
  return client.callsTo("applyCommand").map((call) => call.args[1] as CommandEnvelopeV1);
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("optimistic edits", () => {
  it("shows an edit at once and confirms it with the service revision", async () => {
    const { client, store, move, clipStart } = await setup();
    const held = gate();
    client.applyGate = held.promise;

    const done = store.dispatchCommand(move(1_000_000));
    expect(clipStart()).toBe(1_000_000);
    const pendingState = store.getState();
    expect(pendingState.pendingEdits).toBe(1);
    expect(pendingState.project.snapshot?.revision).toBe(0);
    expect([hasUnsavedChanges(pendingState), canUndo(pendingState), canRedo(pendingState)]).toEqual(
      [true, true, false],
    );

    held.open();
    await expect(done).resolves.toBe(true);
    expect(store.getState()).toMatchObject({ pendingEdits: 0 });
    expect(store.getState().project.snapshot?.revision).toBe(1);
    expect(clipStart()).toBe(1_000_000);
  });

  it("stacks quick edits and sends each against the revision before it", async () => {
    const { client, store, move, clipStart } = await setup();
    const held = gate();
    client.applyGate = held.promise;

    const first = store.dispatchCommand(move(1_000_000));
    const second = store.dispatchCommand(move(3_000_000));
    expect([clipStart(), store.getState().pendingEdits]).toEqual([3_000_000, 2]);

    held.open();
    await Promise.all([first, second]);
    expect(envelopes(client).map((envelope) => envelope.expectedRevision)).toEqual([0, 1]);
    expect([clipStart(), store.getState().project.snapshot?.revision]).toEqual([3_000_000, 2]);
  });

  it("rolls back a rejected edit, keeps later ones, and says so", async () => {
    const { client, store, move, clipStart } = await setup();
    const held = gate();
    client.applyGate = held.promise;
    client.failNext.applyCommand = new ServiceError(
      {
        code: "INVALID_EDIT_COMMAND",
        message: "The clip cannot move there.",
        details: null,
        currentRevision: 0,
      },
      422,
    );

    const rejected = store.dispatchCommand(move(1_000_000));
    const kept = store.dispatchCommand(move(5_000_000));
    expect(clipStart()).toBe(5_000_000);
    held.open();
    await expect(rejected).resolves.toBe(false);
    expect(store.getState().editAnnouncement).toBe(
      "The move clip was not applied and has been undone.",
    );
    expect(store.getState().lastError?.message).toBe("The clip cannot move there.");
    await expect(kept).resolves.toBe(true);
    expect([clipStart(), store.getState().pendingEdits]).toEqual([5_000_000, 0]);
  });

  it("rolls back on a revision conflict and adopts the service state", async () => {
    const { client, store, move, clipStart } = await setup();
    const held = gate();
    client.applyGate = held.promise;
    client.advanceExternally();

    const done = store.dispatchCommand(move(4_000_000));
    expect(clipStart()).toBe(4_000_000);
    held.open();
    await expect(done).resolves.toBe(false);
    expect(store.getState().lastError?.code).toBe(SERVICE_ERROR_CODES.revisionConflict);
    expect([clipStart(), store.getState().project.snapshot?.revision]).toEqual([0, 1]);
    expect(client.callsTo("loadProject")).toHaveLength(2);
  });

  it("replaces the optimistic result with what the service actually stored", async () => {
    // This fake service records the command but does not change the timeline.
    const { client, store, move, clipStart } = await setup(false);
    const held = gate();
    client.applyGate = held.promise;
    const done = store.dispatchCommand(move(1_000_000));
    expect(clipStart()).toBe(1_000_000);
    held.open();
    await done;
    expect(clipStart()).toBe(0);
  });

  it("keeps pending edits on top of a snapshot refreshed meanwhile", async () => {
    const { client, store, move, clipStart } = await setup();
    const held = gate();
    client.applyGate = held.promise;
    const done = store.dispatchCommand(move(2_000_000));
    // An edit made elsewhere arrives while this one is in flight.
    client.advanceExternally();
    await store.resync("revision_gap");
    expect([clipStart(), store.getState().project.snapshot?.revision]).toEqual([2_000_000, 1]);
    held.open();
    await done;
    expect(store.getState().pendingEdits).toBe(0);
  });

  it("announces what undo and redo changed", async () => {
    const { client, store, variantId } = await setup();
    await store.dispatchCommand({
      type: "split_clip",
      variantId,
      trackId: "video-1",
      clipId: "clip-a",
      splitAtUs: 1_000_000,
      rightClipId: "clip-b",
    });
    await store.undo();
    expect(store.getState().editAnnouncement).toBe("Undid split clip.");
    await store.redo();
    expect(store.getState().editAnnouncement).toBe("Redid split clip.");
    expect(client.callsTo("undo")).toHaveLength(1);
    await flush();
  });

  it("does not show edits for a project that was closed meanwhile", async () => {
    const { client, store, move } = await setup();
    const held = gate();
    client.applyGate = held.promise;
    const done = store.dispatchCommand(move(1_000_000));
    store.closeProject();
    held.open();
    await expect(done).resolves.toBe(false);
    expect(store.getState()).toMatchObject({ pendingEdits: 0, project: { snapshot: null } });
  });
});
