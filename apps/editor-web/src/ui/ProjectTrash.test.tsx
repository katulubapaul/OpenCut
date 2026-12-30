// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ServiceError } from "../api/errors.js";
import type { ProjectSummary } from "../api/responses.js";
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
import { deletionWarning } from "./ProjectBrowser.js";

afterEach(() => {
  cleanup();
});

function summary(projectId: string, name: string): ProjectSummary {
  return {
    projectId,
    name,
    revision: 0,
    updatedAt: "2025-01-01T00:00:00.000Z",
    assetCount: 1,
    durationUs: 5_000_000,
    coverAssetId: null,
  };
}

function renderApp(configure: (client: FakeServiceClient) => void = () => {}) {
  const client = new FakeServiceClient(buildSnapshot("Lesson One"));
  client.projects = [summary("project-a", "Lesson One"), summary("project-b", "Lesson Two")];
  configure(client);
  const store = createEditorStore({
    client,
    connectEvents: createEventRecorder().connectEvents,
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
  return { client, store };
}

function trashToggle(): HTMLElement {
  return screen.getByRole("button", { name: /^Trash/ });
}

describe("project trash", () => {
  it("moves a project to the trash from its card and announces it", async () => {
    const { client } = renderApp();
    fireEvent.click(await screen.findByRole("button", { name: "Move Lesson One to the trash" }));

    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Open Lesson One" })).toBeNull(),
    );
    expect(client.callsTo("trashProject")[0]?.args).toEqual(["project-a"]);
    expect(screen.getByRole("button", { name: "Open Lesson Two" })).toBeTruthy();
    expect(screen.getByText(/Lesson One was moved to the trash/).getAttribute("role")).toBe(
      "status",
    );
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Recent projects" }));
    expect(trashToggle().textContent).toBe("Trash (1)");
  });

  it("shows why a busy project was not moved", async () => {
    renderApp((client) => {
      client.failNext.trashProject = new ServiceError(
        {
          code: "PROJECT_BUSY",
          message: "This project is still exporting.",
          details: null,
          currentRevision: null,
        },
        409,
      );
    });
    fireEvent.click(await screen.findByRole("button", { name: "Move Lesson One to the trash" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "Lesson One was not moved to the trash. This project is still exporting.",
    );
    expect(screen.getByRole("button", { name: "Open Lesson One" })).toBeTruthy();
  });

  it("restores a project from the trash", async () => {
    const { client } = renderApp((fake) => {
      fake.trash = [
        {
          ...summary("project-c", "Old Lesson"),
          trashedAt: "2025-01-01T00:00:00.000Z",
          exportCount: 0,
          recordingCount: 0,
        },
      ];
    });
    await waitFor(() => expect(trashToggle().textContent).toBe("Trash (1)"));
    fireEvent.click(trashToggle());
    expect(trashToggle().getAttribute("aria-expanded")).toBe("true");

    const list = screen.getByRole("list", { name: "Projects in the trash" });
    fireEvent.click(within(list).getByRole("button", { name: "Restore Old Lesson" }));

    expect(await screen.findByRole("button", { name: "Open Old Lesson" })).toBeTruthy();
    expect(client.callsTo("restoreProject")[0]?.args).toEqual(["project-c"]);
    expect(screen.getByText("The trash is empty.")).toBeTruthy();
    expect(document.activeElement).toBe(trashToggle());
  });

  it("asks before deleting permanently, naming what is deleted and what is kept", async () => {
    const { client } = renderApp((fake) => {
      fake.trash = [
        {
          ...summary("project-c", "Old Lesson"),
          trashedAt: "2025-01-01T00:00:00.000Z",
          exportCount: 2,
          recordingCount: 0,
        },
      ];
    });
    await waitFor(() => expect(trashToggle().textContent).toBe("Trash (1)"));
    fireEvent.click(trashToggle());

    fireEvent.click(screen.getByRole("button", { name: "Delete Old Lesson permanently" }));
    const confirm = screen.getByRole("group", { name: "Delete Old Lesson permanently?" });
    expect(confirm.getAttribute("aria-describedby")).not.toBeNull();
    expect(confirm.textContent).toContain("and 2 exported videos saved by OpenCut will be deleted");
    expect(confirm.textContent).toContain("Your original media files are kept.");
    // Focus starts on the safe choice.
    expect(document.activeElement).toBe(within(confirm).getByRole("button", { name: "Cancel" }));

    fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Delete Old Lesson permanently" }),
      ),
    );
    expect(client.callsTo("deleteProjectPermanently")).toHaveLength(0);

    fireEvent.click(screen.getByRole("button", { name: "Delete Old Lesson permanently" }));
    fireEvent.click(
      within(screen.getByRole("group", { name: "Delete Old Lesson permanently?" })).getByRole(
        "button",
        { name: "Delete permanently" },
      ),
    );

    expect(await screen.findByText("The trash is empty.")).toBeTruthy();
    expect(client.callsTo("deleteProjectPermanently")[0]?.args).toEqual(["project-c"]);
    expect(screen.getByText(/Old Lesson was deleted permanently/).getAttribute("role")).toBe(
      "status",
    );
    expect(screen.queryByRole("button", { name: "Open Old Lesson" })).toBeNull();
  });

  it("words the warning for projects with and without exports", () => {
    const item = {
      ...summary("project-c", "Old Lesson"),
      trashedAt: "2025-01-01T00:00:00.000Z",
      exportCount: 1,
      recordingCount: 0,
    };
    expect(deletionWarning(item)).toBe(
      "Its edits, history, and preview copies, and 1 exported video saved by OpenCut will be deleted. Your original media files are kept. This cannot be undone.",
    );
    expect(deletionWarning({ ...item, recordingCount: 2 })).toBe(
      "Its edits, history, and preview copies, and 1 exported video saved by OpenCut and 2 voice-over recordings will be deleted. Your original media files are kept. This cannot be undone.",
    );
    expect(deletionWarning({ ...item, exportCount: 0 })).toBe(
      "Its edits, history, and preview copies will be deleted. Your original media files are kept. This cannot be undone.",
    );
  });
});
