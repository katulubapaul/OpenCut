// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { clientError } from "../api/errors.js";
import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { createEditorStore } from "../store/editor-store.js";
import {
  buildSnapshot,
  createEventRecorder,
  FakeServiceClient,
  sequentialIds,
} from "../test-support/fake-service.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { App } from "./App.js";

afterEach(() => {
  cleanup();
});

function renderApp(configure: (client: FakeServiceClient) => void = () => {}) {
  const client = new FakeServiceClient(buildSnapshot("Lesson One"));
  client.projects = [
    {
      projectId: client.snapshot.projectId,
      name: "Lesson One",
      revision: 0,
      updatedAt: "2025-01-01T00:00:00.000Z",
      assetCount: 2,
      durationUs: 65_000_000,
      coverAssetId: null,
    },
  ];
  configure(client);
  const recorder = createEventRecorder();
  const store = createEditorStore({
    client,
    connectEvents: recorder.connectEvents,
    createId: sequentialIds(),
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
  return { client, store, recorder };
}

describe("App", () => {
  it("lists projects and opens one into the editor with focus on its heading", async () => {
    const { client } = renderApp();

    const open = await screen.findByRole("button", { name: "Open Lesson One" });
    // The card describes the project: its media, length, and when it changed.
    const details = document.getElementById(open.getAttribute("aria-describedby") ?? "");
    expect(details?.textContent).toMatch(/^2 media files · 1:05\. Updated /);
    fireEvent.click(open);

    const heading = await screen.findByRole("heading", { level: 2, name: "Lesson One" });
    expect(heading).toHaveProperty("ownerDocument.activeElement", heading);
    expect(client.callsTo("loadProject")).toHaveLength(1);
    expect(screen.getByRole("region", { name: "Timeline" })).toBeTruthy();
    expect(screen.getByTestId("save-status").textContent).toBe("All changes saved");
  });

  it("creates a project from the labelled name field", async () => {
    const { client } = renderApp();
    const create = screen.getByRole("button", { name: "Create project" });
    expect(create).toHaveProperty("disabled", true);

    fireEvent.change(screen.getByLabelText("Project name"), { target: { value: "Fractions 101" } });
    fireEvent.click(create);

    await screen.findByRole("heading", { level: 2, name: "Fractions 101" });
    expect(client.callsTo("createProject")[0]?.args[0]).toMatchObject({ name: "Fractions 101" });
  });

  it("shows an actionable error when projects fail to load and retries", async () => {
    renderApp((client) => {
      client.failNext.listProjects = clientError(
        "network_unavailable",
        "The local service could not be reached.",
      );
    });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("The local service could not be reached.");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry loading projects" }));

    expect(await screen.findByRole("button", { name: "Open Lesson One" })).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("exposes command state to assistive technology and runs commands from the keyboard", async () => {
    const { store, client } = renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "Open Lesson One" }));
    await screen.findByRole("heading", { level: 2, name: "Lesson One" });

    const toolbar = screen.getByRole("toolbar", { name: "Project and history" });
    const undo = within(toolbar).getByRole("button", { name: "Undo" });
    const save = within(toolbar).getByRole("button", { name: "Save project" });
    expect(undo.getAttribute("aria-keyshortcuts")).toBe("Control+Z");
    expect(undo).toHaveProperty("disabled", true);
    expect(save.getAttribute("aria-keyshortcuts")).toBe("Control+S");

    const snapshot = store.getState().project.snapshot;
    if (snapshot === null) throw new Error("No project open");
    await act(() =>
      store.dispatchCommand({
        type: "delete_clip",
        variantId: snapshot.activeVariantId,
        trackId: snapshot.variants[snapshot.activeVariantId]?.tracks[0]?.id ?? "",
        clipId: "clip-a",
      }),
    );
    expect(undo).toHaveProperty("disabled", false);
    expect(screen.getByTestId("save-status").textContent).toBe("Unsaved changes");

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    await waitFor(() => expect(client.callsTo("undo")).toHaveLength(1));

    fireEvent.keyDown(window, { key: "s", ctrlKey: true });
    await waitFor(() =>
      expect(screen.getByTestId("save-status").textContent).toBe("All changes saved"),
    );
    expect(client.callsTo("save")).toHaveLength(1);
  });

  it("announces autosave status changes in a polite live region", async () => {
    const { recorder } = renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "Open Lesson One" }));
    await screen.findByRole("heading", { level: 2, name: "Lesson One" });
    const region = screen.getByTestId("autosave-status");
    expect(region.getAttribute("role")).toBe("status");
    expect(region.getAttribute("aria-live")).toBe("polite");
    expect(region.textContent).toBe("Autosave on");

    const handlers = recorder.connections[0]?.handlers;
    if (handlers === undefined) throw new Error("Events were not connected");
    const push = (status: "pending" | "saved" | "failed", failureCode: string | null = null) =>
      act(() =>
        handlers.onEvent({
          schemaVersion: 1,
          eventId: `autosave-${status}`,
          projectId: "p",
          occurredAt: "2025-01-01T00:00:00.000Z",
          type: "project.autosave_changed",
          payload: { status, snapshotId: status === "saved" ? "snap-1" : null, failureCode },
        }),
      );

    push("pending");
    expect(region.textContent).toBe("Autosave pending");
    push("saved");
    expect(region.textContent).toBe("Autosaved");
    push("failed", "STORAGE_FULL");
    expect(region.textContent).toBe(
      "Autosave failed because the disk is full. Your edits are kept and autosave will retry.",
    );
  });
});
