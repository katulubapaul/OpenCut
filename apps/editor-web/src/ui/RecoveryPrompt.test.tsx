// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import type { RecoveryOffer } from "../api/responses.js";
import { createCoreCommandRegistry } from "../commands/core-commands.js";
import { createEditorStore } from "../store/editor-store.js";
import { buildSnapshot, FakeServiceClient, sequentialIds } from "../test-support/fake-service.js";
import { App } from "./App.js";

afterEach(() => {
  cleanup();
});

function offer(overrides: Partial<RecoveryOffer> = {}): RecoveryOffer {
  return {
    projectId: "project-1",
    projectName: "Lesson One",
    kind: "review",
    committedRevision: 3,
    recoveredRevision: 3,
    savedRevision: null,
    baseSource: "autosave",
    snapshot: {
      snapshotId: "snap-1",
      kind: "autosave",
      revision: 1,
      createdAt: "2025-01-01T00:00:00.000Z",
    },
    editsAfterSnapshot: 2,
    unreadableSnapshots: [],
    lostRevisions: null,
    undoHistory: "full",
    canAccept: true,
    message: "OpenCut closed unexpectedly. Lesson One kept every committed edit, up to revision 3.",
    detectedAt: "2025-01-01T00:00:01.000Z",
    ...overrides,
  };
}

function renderWithOffers(offers: RecoveryOffer[]) {
  const client = new FakeServiceClient(buildSnapshot("Lesson One"));
  client.recoveryOffers = offers;
  const store = createEditorStore({ client, createId: sequentialIds() });
  render(
    <App
      store={store}
      registry={createCoreCommandRegistry()}
      isApple={false}
      keyboardTarget={window}
    />,
  );
  return { client, store };
}

describe("RecoveryPrompt", () => {
  it("shows no prompt when there is nothing to recover", async () => {
    const { client } = renderWithOffers([]);
    await waitFor(() => expect(client.callsTo("getRecovery")).toHaveLength(1));
    expect(screen.queryByRole("region", { name: /Recover work/ })).toBeNull();
    const status = screen.getByTestId("recovery-status");
    expect(status.getAttribute("role")).toBe("status");
    expect(status.getAttribute("aria-live")).toBe("polite");
  });

  it("offers recovery with labelled actions and announces the accepted outcome", async () => {
    const { client } = renderWithOffers([offer()]);

    const region = await screen.findByRole("region", {
      name: "Recover work after an unexpected exit",
    });
    expect(within(region).getByText(/kept every committed edit/)).toBeTruthy();
    const keep = within(region).getByRole("button", {
      name: "Keep recovered edits: Lesson One",
    });
    expect(
      within(region).getByRole("button", { name: "Dismiss recovery: Lesson One" }),
    ).toBeTruthy();

    fireEvent.click(keep);
    await waitFor(() =>
      expect(screen.getByTestId("recovery-status").textContent).toBe(
        "Lesson One was recovered at revision 3.",
      ),
    );
    expect(client.callsTo("decideRecovery")[0]?.args).toEqual([
      "project-1",
      { decision: "accept", idempotencyKey: expect.any(String) },
    ]);
    expect(screen.queryByRole("region", { name: /Recover work/ })).toBeNull();
    // Accepting refreshes the project list so a restored project can be opened.
    await waitFor(() => expect(client.callsTo("listProjects").length).toBeGreaterThanOrEqual(2));
  });

  it("offers only dismissal when a project cannot be restored", async () => {
    const { client } = renderWithOffers([
      offer({
        kind: "restore",
        recoveredRevision: null,
        canAccept: false,
        message: "Lesson One could not be read and cannot be restored automatically.",
      }),
    ]);

    const region = await screen.findByRole("region", { name: /Recover work/ });
    expect(within(region).queryByRole("button", { name: /Restore project/ })).toBeNull();
    fireEvent.click(within(region).getByRole("button", { name: "Dismiss recovery: Lesson One" }));
    await waitFor(() =>
      expect(screen.getByTestId("recovery-status").textContent).toBe(
        "Recovery for Lesson One was dismissed.",
      ),
    );
    expect(client.callsTo("decideRecovery")[0]?.args[1]).toMatchObject({ decision: "dismiss" });
  });
});
