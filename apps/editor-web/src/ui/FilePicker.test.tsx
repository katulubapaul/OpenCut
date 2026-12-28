// @vitest-environment jsdom
import type { FileEntryV1, FileListingResponseV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { createEditorStore } from "../store/editor-store.js";
import { fakePreviewEnvironment } from "../test-support/fake-preview.js";
import { FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { App } from "./App.js";
import { formatSize } from "./FilePicker.js";

afterEach(() => {
  cleanup();
});

const ROOT = "C:\\Users\\Admin";
const VIDEOS = `${ROOT}\\Videos`;

function entry(
  name: string,
  path: string,
  kind: FileEntryV1["kind"],
  media: FileEntryV1["media"] = null,
): FileEntryV1 {
  return {
    name,
    path,
    kind,
    sizeBytes: kind === "file" ? 5_242_880 : null,
    modifiedAt: null,
    media,
  };
}

function folders(): Map<string, FileListingResponseV1> {
  return new Map([
    [
      "",
      { path: null, parent: null, truncated: false, entries: [entry("Admin", ROOT, "directory")] },
    ],
    [
      ROOT,
      {
        path: ROOT,
        parent: null,
        truncated: false,
        entries: [entry("Videos", VIDEOS, "directory")],
      },
    ],
    [
      VIDEOS,
      {
        path: VIDEOS,
        parent: ROOT,
        truncated: false,
        entries: [
          entry("lesson.mp4", `${VIDEOS}\\lesson.mp4`, "file", "video"),
          entry("voice.wav", `${VIDEOS}\\voice.wav`, "file", "audio"),
          entry("notes.txt", `${VIDEOS}\\notes.txt`, "file"),
        ],
      },
    ],
  ]);
}

async function open() {
  const snapshot: ProjectSnapshotV1 = new ProjectBuilder("picker").named("Picker").build();
  const client = new FakeServiceClient(snapshot);
  client.folders = folders();
  client.importResult = { revision: 1, accepted: [], rejected: [] };
  const store = createEditorStore({ client, createId: sequentialIds("p") });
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
  await screen.findByRole("heading", { level: 2, name: snapshot.name });
  return { client };
}

describe("choosing media files by browsing", () => {
  it("browses into a folder, picks media files, and imports their full paths", async () => {
    const { client } = await open();
    const browse = screen.getByRole("button", { name: "Browse for media…" });
    fireEvent.click(browse);
    const dialog = screen.getByRole("dialog", { name: "Choose media files" });
    // Focus moves into the dialog.
    expect(document.activeElement).toBe(
      within(dialog).getByRole("heading", { name: "Choose media files" }),
    );

    fireEvent.click(await within(dialog).findByRole("button", { name: "Open folder Admin" }));
    fireEvent.click(await within(dialog).findByRole("button", { name: "Open folder Videos" }));
    await within(dialog).findByRole("checkbox", { name: /lesson\.mp4/ });
    expect(within(dialog).getByRole("status").textContent).toBe(
      "0 folders, 2 media files (1 other file not shown).",
    );
    expect(within(dialog).queryByText("notes.txt")).toBeNull();

    const importButton = within(dialog).getByRole("button", { name: /^Import/ });
    expect(importButton).toHaveProperty("disabled", true);
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /lesson\.mp4/ }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /voice\.wav/ }));
    expect(importButton.textContent).toBe("Import 2 files");
    fireEvent.click(importButton);

    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(client.callsTo("importAssets")).toHaveLength(1));
    expect(client.callsTo("importAssets")[0]?.args[1]).toMatchObject({
      sourceUris: [`${VIDEOS}\\lesson.mp4`, `${VIDEOS}\\voice.wav`],
    });
    expect(client.callsTo("listFiles").map((call) => call.args[0])).toEqual([null, ROOT, VIDEOS]);
  });

  it("goes up, closes with Escape, and returns focus to Browse", async () => {
    await open();
    const browse = screen.getByRole("button", { name: "Browse for media…" });
    fireEvent.click(browse);
    const dialog = screen.getByRole("dialog");
    const up = within(dialog).getByRole("button", { name: "Up" });
    await within(dialog).findByRole("button", { name: "Open folder Admin" });
    // The top level has nowhere to go up to.
    expect(up).toHaveProperty("disabled", true);
    fireEvent.click(within(dialog).getByRole("button", { name: "Open folder Admin" }));
    await within(dialog).findByRole("button", { name: "Open folder Videos" });
    fireEvent.click(up);
    await within(dialog).findByRole("button", { name: "Open folder Admin" });

    // Editor shortcuts do not run behind the dialog, and Escape closes it.
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(browse));
  });

  it("keeps Tab inside the dialog", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Browse for media…" }));
    const dialog = screen.getByRole("dialog");
    await within(dialog).findByRole("button", { name: "Open folder Admin" });
    const close = within(dialog).getByRole("button", { name: "Close" });
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    // From the last control (Cancel, since Import is disabled), Tab wraps to the first.
    cancel.focus();
    fireEvent.keyDown(cancel, { key: "Tab" });
    expect(document.activeElement).toBe(close);
    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(cancel);
  });

  it("explains a folder that cannot be opened and offers a way back", async () => {
    const { client } = await open();
    fireEvent.click(screen.getByRole("button", { name: "Browse for media…" }));
    const dialog = screen.getByRole("dialog");
    client.folders.delete(ROOT);
    fireEvent.click(await within(dialog).findByRole("button", { name: "Open folder Admin" }));
    expect((await within(dialog).findByRole("status")).textContent).toBe(
      "This folder cannot be opened.",
    );
    fireEvent.click(within(dialog).getByRole("button", { name: "Go to import folders" }));
    await within(dialog).findByRole("button", { name: "Open folder Admin" });
  });
});

describe("formatSize", () => {
  it("uses short binary units", () => {
    expect(formatSize(512)).toBe("512 B");
    expect(formatSize(5_242_880)).toBe("5.0 MB");
    expect(formatSize(1.5 * 1024 ** 3)).toBe("1.5 GB");
    expect(formatSize(20 * 1024 ** 2)).toBe("20 MB");
  });
});
