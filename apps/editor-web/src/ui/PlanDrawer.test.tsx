// @vitest-environment jsdom
import type { EditPlanItemV1, EditPlanV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { createEditorStore } from "../store/editor-store.js";
import {
  createEventRecorder,
  FakeServiceClient,
  sequentialIds,
} from "../test-support/fake-service.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { App } from "./App.js";
import { showTool } from "../test-support/inspector.js";

afterEach(() => {
  cleanup();
});

const STYLE = {
  fontFamily: "sans-serif",
  fontSizePx: 40,
  color: "#ffffff",
  backgroundColor: null,
  align: "center" as const,
};

/** A 4 s project with a caption at 1-2 s on Captions 1, and a Graphics 1 track. */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("plan-drawer").named("Fractions");
  builder.withTrack("caption", { id: "captions" });
  builder.withTrack("graphic", { id: "graphics" });
  builder.withClip("captions", null, {
    id: "cap",
    timelineStartUs: 1_000_000,
    timelineDurationUs: 1_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 1_000_000,
    generatedContent: { type: "caption", text: "Halves", style: STYLE },
  });
  builder.withClip("captions", null, {
    id: "cap-2",
    timelineStartUs: 3_000_000,
    timelineDurationUs: 1_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 1_000_000,
    generatedContent: { type: "caption", text: "Quarters", style: STYLE },
  });
  return builder.build();
}

function items(snapshot: ProjectSnapshotV1): EditPlanItemV1[] {
  const variantId = snapshot.activeVariantId;
  return [
    {
      id: "item-caption",
      summary: "Clarify the caption",
      reason: "Names the whole.",
      affectedRange: { startUs: 1_000_000, endUs: 2_000_000 },
      command: {
        type: "update_caption",
        variantId,
        trackId: "captions",
        clipId: "cap",
        text: "Halves of a whole",
        range: { startUs: 1_000_000, endUs: 2_000_000 },
        style: STYLE,
      },
      preconditionRevision: 0,
      decision: "pending",
    },
    {
      id: "item-title",
      summary: "Add a title",
      reason: "Introduces the topic.",
      affectedRange: { startUs: 0, endUs: 1_000_000 },
      command: {
        type: "add_clip",
        variantId,
        trackId: "graphics",
        clip: {
          id: "title-clip",
          assetId: null,
          timelineStartUs: 0,
          timelineDurationUs: 1_000_000,
          sourceStartUs: 0,
          sourceDurationUs: 1_000_000,
          transform: null,
          gain: null,
          generatedContent: { type: "text", text: "Fractions", style: STYLE },
        },
      },
      preconditionRevision: 0,
      decision: "pending",
    },
  ];
}

function plan(snapshot: ProjectSnapshotV1, overrides: Partial<EditPlanV1> = {}): EditPlanV1 {
  return {
    schemaVersion: 1,
    id: "plan-1",
    projectId: snapshot.projectId,
    request: "Make it clearer",
    status: "ready",
    baseRevision: 0,
    items: items(snapshot),
    omittedItems: [],
    suggestions: [],
    error: null,
    disclosureRecordId: "d",
    providerMetadata: { provider: "fake", model: null, requestId: null, details: {} },
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-01T00:00:00.000Z",
    ...overrides,
  };
}

const provider = {
  id: "cloud",
  name: "Cloud planner",
  destination: "planner.example.test",
  location: "remote" as const,
  contentCategories: ["project_structure" as const, "transcript" as const],
};

async function open(
  configure: (client: FakeServiceClient, snapshot: ProjectSnapshotV1) => void = () => undefined,
) {
  const snapshot = lesson();
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
  client.aiProviders = [provider];
  configure(client, snapshot);
  const recorder = createEventRecorder();
  const store = createEditorStore({
    client,
    connectEvents: recorder.connectEvents,
    createId: sequentialIds("a"),
  });
  render(
    <App
      store={store}
      registry={createCoreCommandRegistry()}
      isApple={false}
      keyboardTarget={window}
      previewEnvironment={fakePreviewEnvironment().environment}
    />,
  );
  await act(() => store.openProject(snapshot.projectId));
  const heading = await screen.findByRole("heading", { level: 2, name: snapshot.name });
  // Opening a project moves focus to its heading. Wait for that so it cannot land later
  // and take focus away from what a test checks.
  await waitFor(() => expect(document.activeElement).toBe(heading));
  showTool("AI plan");
  return { client, store, recorder, snapshot };
}

function captionText(store: ReturnType<typeof createEditorStore>, clipId = "cap"): string {
  const snapshot = store.getState().project.snapshot;
  const clip = snapshot?.variants[snapshot.activeVariantId]?.tracks
    .find((track) => track.id === "captions")
    ?.clips.find((item) => item.id === clipId);
  return clip?.generatedContent?.type === "caption" ? clip.generatedContent.text : "";
}

describe("AI plan drawer: asking for a plan", () => {
  it("shows what will be sent and where, and sends only after confirmation", async () => {
    const { client } = await open((fake) => {
      fake.firstAiTransfer = true;
    });
    const form = await screen.findByRole("form", { name: "Ask for an edit plan" });
    fireEvent.change(within(form).getByLabelText("What should change?"), {
      target: { value: "Remove the pauses" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Review what will be sent" }));

    const confirm = await screen.findByRole("group", { name: "Confirm AI request" });
    expect(within(confirm).getByRole("alert").textContent).toBe(
      "This is the first time this project sends content to planner.example.test.",
    );
    expect(screen.getByTestId("ai-disclosure").textContent).toBe(
      "Your request and the timeline structure (track and clip timing, caption text) and the transcript words on the timeline for the whole timeline will be sent to planner.example.test (Cloud planner). The project name, file names and paths are not sent.",
    );
    expect(within(confirm).getByText("Show exactly what is sent")).toBeTruthy();
    expect(client.callsTo("createAiDisclosure")[0]?.args[1]).toMatchObject({
      providerId: "cloud",
      selectedRanges: [],
    });
    // Reviewing sends nothing.
    expect(client.callsTo("createAiPlan")).toEqual([]);
    const send = within(confirm).getByRole("button", { name: "Send and ask for a plan" });
    // The panel moves focus in an effect that runs just after the new controls appear.
    await waitFor(() => expect(document.activeElement).toBe(send));

    fireEvent.click(send);
    await waitFor(() => expect(client.callsTo("createAiPlan")).toHaveLength(1));
    expect(client.callsTo("createAiPlan")[0]?.args[1]).toMatchObject({
      request: "Remove the pauses",
      expectedRevision: 0,
      selectedRanges: [],
      disclosureRecordId: expect.stringMatching(/^disclosure-/) as string,
    });
    expect((await screen.findByTestId("plan-status")).textContent).toBe(
      "The AI service is making a plan…",
    );
  });

  it("limits the request to the selected clips and can be cancelled without sending", async () => {
    const { client, store } = await open();
    act(() => store.setSelection([{ trackId: "captions", clipId: "cap" }]));
    const form = await screen.findByRole("form", { name: "Ask for an edit plan" });
    fireEvent.change(within(form).getByLabelText("What should change?"), {
      target: { value: "Fix this caption" },
    });
    fireEvent.click(within(form).getByLabelText("Only the selected clips"));
    fireEvent.click(within(form).getByRole("button", { name: "Review what will be sent" }));
    const confirm = await screen.findByRole("group", { name: "Confirm AI request" });
    expect(client.callsTo("createAiDisclosure")[0]?.args[1]).toMatchObject({
      selectedRanges: [{ startUs: 1_000_000, endUs: 2_000_000 }],
    });
    expect(within(confirm).queryByRole("alert")).toBeNull();
    expect(screen.getByTestId("ai-disclosure").textContent).toContain(
      "for 00:01.000 to 00:02.000 will be sent",
    );
    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    expect(client.callsTo("createAiPlan")).toEqual([]);
  });

  it("says nothing leaves the computer for a local service", async () => {
    await open((fake) => {
      fake.aiProviders = [
        {
          ...provider,
          id: "local",
          name: "Built-in education edits",
          destination: "This computer",
          location: "local",
        },
      ];
    });
    const form = await screen.findByRole("form", { name: "Ask for an edit plan" });
    fireEvent.change(within(form).getByLabelText("What should change?"), {
      target: { value: "Add chapters" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Review what will be sent" }));
    await screen.findByRole("group", { name: "Confirm AI request" });
    expect(screen.getByTestId("ai-disclosure").textContent).toBe(
      "Your request and the timeline structure (track and clip timing, caption text) and the transcript words on the timeline for the whole timeline stay on this computer and are processed by Built-in education edits. Nothing is sent over the network.",
    );
  });

  it("says so when no AI service is configured", async () => {
    await open((fake) => {
      fake.aiProviders = [];
    });
    expect((await screen.findByText(/No AI service is configured/)).textContent).toContain(
      "Nothing was sent.",
    );
  });
});

describe("AI plan drawer: deciding on changes", () => {
  it("shows each change with its reason and range, and applies only the one approved", async () => {
    const { client, store } = await open((fake, snapshot) => {
      fake.aiPlans = [plan(snapshot)];
    });
    const list = await screen.findByRole("list", { name: "Proposed changes" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual([
      "Clarify the caption" +
        "Names the whole." +
        "Affects 00:01.000 to 00:02.000. Waiting for your decision. Approve to apply this change, or reject it.Approve Reject",
      "Add a title" +
        "Introduces the topic." +
        "Affects 00:00.000 to 00:01.000. Waiting for your decision. Approve to apply this change, or reject it.Approve Reject",
    ]);
    expect(screen.getByTestId("plan-status").textContent).toBe(
      "Plan ready: 2 proposed changes waiting for your decision.",
    );

    fireEvent.click(screen.getByRole("button", { name: "Approve: Clarify the caption" }));
    await waitFor(() => expect(captionText(store)).toBe("Halves of a whole"));
    // Only that item was sent, and it was applied as an edit by the AI.
    expect(client.callsTo("decideAiPlan")[0]?.args[2]).toMatchObject({
      decisions: [{ itemId: "item-caption", decision: "approved" }],
      expectedRevision: 0,
    });
    expect(
      client.callsTo("applyCommand").map((call) => (call.args[1] as { actor: string }).actor),
    ).toEqual(["ai"]);
    expect(screen.getByTestId("edit-announcement").textContent).toBe(
      "Applied: Clarify the caption. You can undo it.",
    );
    expect(
      within(screen.getByTestId("plan-item-item-caption")).getByTestId("item-state").textContent,
    ).toBe("Applied");
    expect(screen.getByTestId("plan-status").textContent).toBe(
      "1 applied, 1 still waiting for your decision.",
    );
    expect(
      within(screen.getByTestId("plan-item-item-caption")).getByRole("button", {
        name: "Approve: Clarify the caption",
      }),
    ).toHaveProperty("disabled", true);
    // The other change is untouched, and the applied one is in the Edit History.
    expect(
      store
        .getState()
        .project.snapshot?.variants[
          store.getState().project.snapshot?.activeVariantId ?? ""
        ]?.tracks.find((track) => track.id === "graphics")?.clips,
    ).toEqual([]);
    expect(store.getState().project.snapshot?.history.entries.at(-1)?.envelope.actor).toBe("ai");

    // Rejecting changes nothing in the project.
    const revision = store.getState().project.snapshot?.revision;
    fireEvent.click(screen.getByRole("button", { name: "Reject: Add a title" }));
    await waitFor(() =>
      expect(screen.getByTestId("plan-status").textContent).toBe("Plan finished: 1 applied."),
    );
    expect(screen.getByTestId("edit-announcement").textContent).toBe(
      "Rejected: Add a title. The project is unchanged.",
    );
    // The rejection added no edit.
    expect(store.getState().project.snapshot?.revision).toBe(revision);
    expect(client.callsTo("applyCommand")).toHaveLength(1);
  });

  it("rejecting everything leaves the project as it was", async () => {
    const { client, store } = await open((fake, snapshot) => {
      fake.aiPlans = [plan(snapshot)];
    });
    fireEvent.click(await screen.findByRole("button", { name: "Reject: Clarify the caption" }));
    await waitFor(() => expect(client.callsTo("decideAiPlan")).toHaveLength(1));
    fireEvent.click(screen.getByRole("button", { name: "Reject: Add a title" }));
    await waitFor(() =>
      expect(screen.getByTestId("plan-status").textContent).toBe(
        "Plan finished: no changes were applied.",
      ),
    );
    expect(client.callsTo("applyCommand")).toEqual([]);
    expect(captionText(store)).toBe("Halves");
  });

  it("follows live plan events and shows failures plainly", async () => {
    const { recorder, snapshot } = await open();
    const push = (next: EditPlanV1) =>
      act(() =>
        recorder.connections[0]?.handlers.onEvent({
          schemaVersion: 1,
          eventId: `e-${next.updatedAt}`,
          projectId: snapshot.projectId,
          occurredAt: next.updatedAt,
          type: "ai.plan_changed",
          payload: next,
        }),
      );
    push(plan(snapshot, { status: "draft", items: [], updatedAt: "2025-01-01T00:00:01.000Z" }));
    expect(screen.getByTestId("plan-status").textContent).toBe("The AI service is making a plan…");
    push(
      plan(snapshot, {
        status: "failed",
        items: [],
        error: {
          code: "AI_REQUEST_UNSUPPORTED",
          message:
            "This request cannot be done with the editing operations OpenCut supports. Nothing was changed.",
        },
        updatedAt: "2025-01-01T00:00:02.000Z",
      }),
    );
    expect(screen.getAllByRole("alert").map((alert) => alert.textContent)).toContain(
      "This request cannot be done with the editing operations OpenCut supports. Nothing was changed.",
    );
    expect(screen.queryByRole("list", { name: "Proposed changes" })).toBeNull();
  });

  it("shows out-of-date changes, disables them, and tells the Creator what to do", async () => {
    const { client } = await open((fake, snapshot) => {
      const stale = plan(snapshot);
      stale.items = stale.items.map((item) => ({ ...item, decision: "stale" as const }));
      stale.status = "cancelled";
      fake.aiPlans = [stale];
    });
    expect((await screen.findByTestId("plan-status")).textContent).toBe(
      "Plan out of date: the timeline changed, so nothing more can be applied. Ask for a new plan.",
    );
    for (const name of [
      "Approve: Clarify the caption",
      "Reject: Clarify the caption",
      "Approve: Add a title",
    ]) {
      expect(screen.getByRole("button", { name })).toHaveProperty("disabled", true);
    }
    expect(screen.getAllByTestId("item-state").map((element) => element.textContent)).toEqual([
      "Out of date",
      "Out of date",
    ]);
    expect(client.callsTo("decideAiPlan")).toEqual([]);
  });

  it("lists left-out changes and B-roll suggestions, which only move the playhead", async () => {
    const { client, store } = await open((fake, snapshot) => {
      fake.aiPlans = [
        plan(snapshot, {
          omittedItems: [
            {
              index: 2,
              code: "AI_ITEM_OUTSIDE_SELECTION",
              message: "The proposed change is outside the part of the timeline you selected.",
            },
          ],
          suggestions: [
            {
              kind: "b_roll",
              range: { startUs: 2_000_000, endUs: 3_000_000 },
              query: "fraction pizza",
              reason: "Footage could illustrate this.",
            },
          ],
        }),
      ];
    });
    expect((await screen.findByText("1 proposed change was left out")).textContent).toBeTruthy();
    expect(screen.getByRole("list", { name: "Changes left out" }).textContent).toBe(
      "The proposed change is outside the part of the timeline you selected.",
    );
    const suggestions = screen.getByRole("list", { name: "B-roll suggestions" });
    expect(suggestions.textContent).toContain(
      "Search for “fraction pizza” (00:02.000 to 00:03.000). Footage could illustrate this.",
    );
    fireEvent.click(within(suggestions).getByRole("button", { name: "Go to 00:02.000" }));
    expect(store.getState().playheadUs).toBe(2_000_000);
    expect(client.callsTo("decideAiPlan")).toEqual([]);
  });
});

describe("AI plan drawer: event and response order", () => {
  it("keeps a finished plan when the slower create response arrives after its event", async () => {
    const { client, recorder, snapshot } = await open();
    const original = client.createAiPlan.bind(client);
    client.createAiPlan = async (projectId, input) => {
      const draft = await original(projectId, input);
      // The plan finishes before the create response reaches the editor.
      const ready = { ...plan(snapshot, { id: draft.id, updatedAt: "2025-01-01T00:00:01.000Z" }) };
      recorder.connections[0]!.handlers.onEvent({
        schemaVersion: 1,
        eventId: "ready",
        projectId: snapshot.projectId,
        occurredAt: ready.updatedAt,
        type: "ai.plan_changed",
        payload: ready,
      });
      return draft;
    };
    const form = await screen.findByRole("form", { name: "Ask for an edit plan" });
    fireEvent.change(within(form).getByLabelText("What should change?"), {
      target: { value: "Tidy" },
    });
    fireEvent.click(within(form).getByRole("button", { name: "Review what will be sent" }));
    fireEvent.click(await screen.findByRole("button", { name: "Send and ask for a plan" }));
    await waitFor(() => expect(client.callsTo("createAiPlan")).toHaveLength(1));
    await waitFor(() =>
      expect(screen.getByTestId("plan-status").textContent).toMatch(/^Plan ready/),
    );
  });
});
