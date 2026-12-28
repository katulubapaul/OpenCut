// @vitest-environment jsdom
import {
  CONTRACT_SCHEMA_VERSION,
  type EditPlanV1,
  type MediaJobV1,
  type McpProjectServerV1,
  type ProjectSnapshotV1,
  type ToolCallRecordV1,
} from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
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

/*
 * Operation feedback, labels, keyboard access, and focus management (Requirements 8.3,
 * 9.2, 10.4–10.6).
 */

afterEach(() => {
  cleanup();
});

function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("a11y").named("Lesson One");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "slides",
    sourceUri: "file:///lessons/slides.png",
  });
  builder.withTrack("video", { id: "v1" });
  builder.withClip("v1", "slides", { id: "clip" });
  return builder.build() as ProjectSnapshotV1;
}

function mediaJob(overrides: Partial<MediaJobV1>): MediaJobV1 {
  return {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    kind: "media",
    id: "job-proxy",
    projectId: "p",
    assetId: "slides",
    operation: "proxy",
    status: "running",
    progress: {
      percent: 40,
      phase: "encoding",
      processedDurationUs: null,
      estimatedCompletionAt: null,
    },
    attempt: 1,
    maxAttempts: 3,
    errorCode: null,
    errorMessage: null,
    output: null,
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-01T00:00:00.000Z",
    nextAttemptAt: null,
    ...overrides,
  };
}

async function open(
  configure: (client: FakeServiceClient, snapshot: ProjectSnapshotV1) => void = () => undefined,
) {
  const snapshot = lesson();
  const client = new FakeServiceClient(snapshot);
  client.applyEdits = true;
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
  return { client, store, recorder, snapshot };
}

describe("operation feedback", () => {
  it("shows derived-media job states in the media bin, with retry and cancel", async () => {
    const { client, recorder, snapshot } = await open((fake, project) => {
      fake.mediaJobs = [
        mediaJob({ projectId: project.projectId }),
        mediaJob({
          id: "job-thumb",
          operation: "thumbnail",
          status: "failed",
          errorMessage: "The source file could not be decoded.",
          projectId: project.projectId,
        }),
      ];
    });
    const bin = screen.getByRole("region", { name: "Media bin" });
    const proxy = await within(bin).findByTestId("media-job-job-proxy");
    expect(within(proxy).getByRole("status").textContent).toBe(
      "Preview copy: Working 40%. Being made on this computer. Preview uses the original file meanwhile.",
    );
    const thumb = within(bin).getByTestId("media-job-job-thumb");
    expect(within(thumb).getByRole("status").textContent).toBe(
      "Thumbnail: Failed. The source file could not be decoded.",
    );
    fireEvent.click(within(thumb).getByRole("button", { name: "Retry thumbnail" }));
    await waitFor(() =>
      expect(within(thumb).getByRole("status").textContent).toMatch(/^Thumbnail: Waiting\./),
    );
    expect(client.callsTo("mediaJobAction")[0]?.args.slice(1)).toEqual(["job-thumb", "retry"]);

    act(() => {
      recorder.connections[0]!.handlers.onEvent({
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        eventId: "e1",
        projectId: snapshot.projectId,
        occurredAt: "2025-01-01T00:00:05.000Z",
        type: "job.changed",
        payload: mediaJob({
          projectId: snapshot.projectId,
          status: "completed",
          progress: {
            percent: 100,
            phase: "done",
            processedDurationUs: null,
            estimatedCompletionAt: null,
          },
          updatedAt: "2025-01-01T00:00:05.000Z",
        }),
      });
    });
    expect(within(proxy).getByRole("status").textContent).toBe(
      "Preview copy: Ready. Ready to use.",
    );
    expect(within(proxy).queryByRole("button")).toBeNull();
  });
});

describe("media bin thumbnails", () => {
  it("shows the generated thumbnail once it exists, and a placeholder before", async () => {
    const { client, recorder, snapshot } = await open((fake, project) => {
      fake.mediaJobs = [
        mediaJob({
          id: "job-thumb",
          operation: "thumbnail",
          status: "running",
          projectId: project.projectId,
        }),
      ];
    });
    const card = () =>
      screen.getByRole("region", { name: "Media bin" }).querySelector('[data-asset-id="slides"]');
    // Still being made: an icon stands in, and nothing was requested.
    expect(card()?.querySelector(".media-thumb img")).toBeNull();
    expect(card()?.querySelector(".media-thumb svg")).not.toBeNull();
    expect(client.callsTo("getThumbnailUrl")).toEqual([]);

    client.thumbnails.add("slides");
    act(() => {
      recorder.connections[0]!.handlers.onEvent({
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        eventId: "t1",
        projectId: snapshot.projectId,
        occurredAt: "2025-01-01T00:00:05.000Z",
        type: "job.changed",
        payload: mediaJob({
          id: "job-thumb",
          operation: "thumbnail",
          projectId: snapshot.projectId,
          status: "completed",
          updatedAt: "2025-01-01T00:00:05.000Z",
        }),
      });
    });
    await waitFor(() =>
      expect(card()?.querySelector(".media-thumb img")?.getAttribute("src")).toBe(
        "/api/media/thumbnail-slides",
      ),
    );
    // The image is decorative: the card's text and the Add button name the asset.
    expect(card()?.querySelector(".media-thumb")?.getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByRole("button", { name: "Add slides.png to timeline" })).toBeTruthy();
  });
});

describe("keyboard access", () => {
  it("moves focus to any panel and lists every keyboard shortcut", async () => {
    await open();
    const nav = screen.getByRole("navigation", { name: "Go to panel" });
    for (const [label, heading] of [
      ["Timeline", "Timeline"],
      ["Export", "Export"],
      ["MCP tools", "MCP tools"],
      ["Transcript", "Transcript"],
    ] as const) {
      fireEvent.click(within(nav).getByRole("button", { name: label }));
      expect(document.activeElement).toBe(screen.getByRole("heading", { level: 3, name: heading }));
    }
    const shortcuts = screen.getByTestId("keyboard-shortcuts");
    const text = shortcuts.textContent ?? "";
    for (const expected of ["Save", "Undo", "Redo", "Ctrl+S", "Ctrl+Z"])
      expect(text).toContain(expected);
    expect(shortcuts.querySelectorAll("dt").length).toBeGreaterThan(10);
  });

  it("every button and form field in the editor has an accessible name", async () => {
    await open();
    for (const button of screen.getAllByRole("button")) {
      const name = button.getAttribute("aria-label") ?? button.textContent ?? "";
      expect(name.trim().length, button.outerHTML).toBeGreaterThan(0);
    }
    for (const field of document.querySelectorAll("input, select, textarea")) {
      const id = field.getAttribute("id");
      const labelled =
        field.getAttribute("aria-label") !== null ||
        field.getAttribute("aria-labelledby") !== null ||
        (id !== null &&
          [...document.querySelectorAll("label")].some((label) => label.htmlFor === id)) ||
        field.closest("label") !== null;
      expect(labelled, field.outerHTML).toBe(true);
    }
  });
});

describe("focus management", () => {
  const server: McpProjectServerV1 = {
    server: {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: "mcp-1",
      name: "Research",
      transport: {
        type: "http",
        url: "https://research.example.test/mcp",
        headers: {},
        secretHeaders: {},
      },
      destination: "research.example.test",
      location: "remote",
      tools: [],
      toolsDiscoveredAt: null,
      lastError: null,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
    },
    consent: "not_granted",
    consentDecidedAt: null,
    connection: "disconnected",
  };

  it("returns focus to the opener when a confirmation is cancelled", async () => {
    await open((fake) => {
      fake.mcpServers = [server];
    });
    showTool("MCP");
    const card = await screen.findByTestId("mcp-server-mcp-1");
    const opener = within(card).getByRole("button", { name: "Allow Research for this project…" });
    fireEvent.click(opener);
    expect(document.activeElement).toBe(
      within(card).getByRole("button", { name: "Allow for this project" }),
    );
    fireEvent.click(within(card).getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(document.activeElement).toBe(
        within(card).getByRole("button", { name: "Allow Research for this project…" }),
      ),
    );
  });

  it("keeps focus on the decided tool call and plan item instead of losing it", async () => {
    const call = (snapshot: ProjectSnapshotV1): ToolCallRecordV1 => ({
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: "call-1",
      projectId: snapshot.projectId,
      serverId: "mcp-1",
      serverName: "Research",
      destination: "research.example.test",
      toolName: "publish_summary",
      purpose: "Publish",
      redactedInputs: {},
      risk: "publish",
      riskReason: "This tool may publish content.",
      status: "awaiting_approval",
      planId: null,
      dependentPlanItemIds: [],
      result: null,
      failureCode: null,
      failureMessage: null,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
    });
    const plan = (snapshot: ProjectSnapshotV1): EditPlanV1 => ({
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: "plan-1",
      projectId: snapshot.projectId,
      request: "Tidy",
      status: "ready",
      baseRevision: 0,
      items: [
        {
          id: "item-1",
          summary: "Add a track",
          reason: "For titles.",
          affectedRange: null,
          command: {
            type: "add_track",
            variantId: snapshot.activeVariantId,
            track: { id: "titles", kind: "graphic", order: 3, rippleEnabled: false },
          },
          preconditionRevision: 0,
          decision: "pending",
        },
      ],
      omittedItems: [],
      suggestions: [],
      error: null,
      disclosureRecordId: "d",
      providerMetadata: { provider: "fake", model: null, requestId: null, details: {} },
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
    });
    await open((fake, snapshot) => {
      fake.mcpServers = [{ ...server, consent: "granted" }];
      fake.toolCalls = [call(snapshot)];
      fake.aiPlans = [plan(snapshot)];
    });
    showTool("MCP");
    const item = await screen.findByTestId("tool-call-call-1");
    fireEvent.click(within(item).getByRole("button", { name: "Deny publish_summary" }));
    await waitFor(() =>
      expect(document.activeElement).toBe(within(item).getByTestId("tool-call-status")),
    );
    expect(document.activeElement?.textContent).toMatch(/^Denied\./);

    showTool("AI plan");
    const planItem = screen.getByTestId("plan-item-item-1");
    fireEvent.click(within(planItem).getByRole("button", { name: "Reject: Add a track" }));
    await waitFor(() =>
      expect(document.activeElement).toBe(within(planItem).getByTestId("item-state")),
    );
    expect(document.activeElement?.textContent).toBe("Rejected");
  });

  it("moves focus to a new export's status", async () => {
    await open();
    showTool("Export");
    const panel = screen.getByRole("region", { name: "Export" });
    const form = await within(panel).findByRole("form", { name: "Export a video" });
    fireEvent.click(within(form).getByRole("button", { name: "Export YouTube video" }));
    await waitFor(() =>
      expect(document.activeElement?.getAttribute("data-testid")).toBe("render-status"),
    );
    expect(document.activeElement?.textContent).toMatch(/^Waiting\./);
  });
});
