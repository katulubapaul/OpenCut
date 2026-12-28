// @vitest-environment jsdom
import {
  CONTRACT_SCHEMA_VERSION,
  ToolCallStatusSchema,
  type EditPlanV1,
  type McpProjectServerV1,
  type ProjectSnapshotV1,
  type ToolCallRecordV1,
} from "@opencut/contracts";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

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
import { toolCallStatusView, toolRiskText } from "./operation-status.js";
import { showTool } from "../test-support/inspector.js";

afterEach(() => {
  cleanup();
});

function remoteServer(consent: McpProjectServerV1["consent"] = "not_granted"): McpProjectServerV1 {
  return {
    server: {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      id: "mcp-research",
      name: "Research",
      transport: {
        type: "http",
        url: "https://research.example.test/mcp",
        headers: {},
        secretHeaders: { Authorization: "secret:mcp-abc" },
      },
      destination: "research.example.test",
      location: "remote",
      tools: [],
      toolsDiscoveredAt: null,
      lastError: null,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
    },
    consent,
    consentDecidedAt: null,
    connection: "disconnected",
  };
}

function toolCall(
  snapshot: ProjectSnapshotV1,
  overrides: Partial<ToolCallRecordV1> = {},
): ToolCallRecordV1 {
  return {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    id: "call-1",
    projectId: snapshot.projectId,
    serverId: "mcp-research",
    serverName: "Research",
    destination: "research.example.test",
    toolName: "publish_summary",
    purpose: "Publish the lesson summary",
    redactedInputs: { title: "Fractions", body: "Halves and quarters" },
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
    ...overrides,
  };
}

async function open(
  configure: (client: FakeServiceClient, snapshot: ProjectSnapshotV1) => void = () => undefined,
) {
  const snapshot = buildSnapshot("Fractions", "mcp-panel");
  const client = new FakeServiceClient(snapshot);
  configure(client, snapshot);
  const recorder = createEventRecorder();
  const store = createEditorStore({
    client,
    connectEvents: recorder.connectEvents,
    createId: sequentialIds("m"),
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
  showTool("MCP");
  return { client, store, recorder, snapshot };
}

const panel = () => screen.getByRole("region", { name: "MCP tools" });

describe("MCP settings", () => {
  it("shows the destination before allowing a server, then lists its tools", async () => {
    const { client } = await open((fake) => {
      fake.mcpServers = [remoteServer()];
      fake.mcpTools = {
        "mcp-research": [
          {
            serverId: "mcp-research",
            name: "search_papers",
            purpose: "Finds papers about a topic.",
            inputSchema: { type: "object" },
            hints: { readOnly: true, destructive: null, idempotent: null, openWorld: true },
          },
        ],
      };
    });
    const card = await within(panel()).findByTestId("mcp-server-mcp-research");
    expect(within(card).getByTestId("mcp-consent").textContent).toBe("Off for this project");
    expect(card.textContent).toContain(
      "Tool inputs are sent over the network to research.example.test.",
    );
    expect(within(card).queryByRole("button", { name: "Find tools" })).toBeNull();

    fireEvent.click(within(card).getByRole("button", { name: "Allow Research for this project…" }));
    const confirm = within(card).getByRole("group", { name: "Allow Research" });
    expect(within(confirm).getByTestId("mcp-consent-disclosure").textContent).toMatch(
      /^Tool inputs are sent over the network to research\.example\.test\. When the AI proposes/,
    );
    // Opening the confirmation decides nothing.
    expect(client.callsTo("decideMcpConsent")).toEqual([]);
    const allow = within(confirm).getByRole("button", { name: "Allow for this project" });
    // The panel moves focus in an effect that runs just after the new controls appear.
    await waitFor(() => expect(document.activeElement).toBe(allow));
    fireEvent.click(allow);
    await waitFor(() =>
      expect(within(card).getByTestId("mcp-consent").textContent).toBe("Allowed for this project"),
    );
    expect(client.callsTo("decideMcpConsent")[0]?.args.slice(1)).toEqual([
      "mcp-research",
      { decision: "grant", idempotencyKey: expect.any(String) as string },
    ]);
    expect(screen.getByTestId("mcp-announcement").textContent).toBe(
      "Research is allowed for this project.",
    );

    fireEvent.click(within(card).getByRole("button", { name: "Find tools" }));
    const tools = await within(card).findByRole("list", { name: "Tools of Research" });
    expect(tools.textContent).toBe("search_papers: Finds papers about a topic.");

    fireEvent.click(
      within(card).getByRole("button", { name: "Turn off Research for this project" }),
    );
    await waitFor(() =>
      expect(within(card).getByTestId("mcp-consent").textContent).toBe(
        "Turned off for this project",
      ),
    );
    expect(screen.getByTestId("mcp-announcement").textContent).toMatch(
      /No further tool calls will be sent to it\.$/,
    );
  });

  it("adds a server with a write-only credential and removes it after confirmation", async () => {
    const { client } = await open();
    const form = within(panel()).getByRole("form", { name: "Add an MCP server" });
    fireEvent.change(within(form).getByLabelText("Name"), { target: { value: "Glossary" } });
    fireEvent.change(within(form).getByLabelText("Program (absolute path)"), {
      target: { value: "/usr/local/bin/glossary-mcp" },
    });
    fireEvent.change(within(form).getByLabelText("Arguments, one per line"), {
      target: { value: "--stdio\n\n--lang=en" },
    });
    fireEvent.change(within(form).getByLabelText("Credential environment variable (optional)"), {
      target: { value: "API_TOKEN" },
    });
    const secret = within(form).getByLabelText("Credential value");
    expect(secret.getAttribute("type")).toBe("password");
    fireEvent.change(secret, { target: { value: "tok-123456" } });
    fireEvent.click(within(form).getByRole("button", { name: "Add server" }));

    await waitFor(() => expect(client.mcpServers).toHaveLength(1));
    const serverId = client.mcpServers[0]?.server.id ?? "";
    const card = await within(panel()).findByTestId(`mcp-server-${serverId}`);
    expect(client.callsTo("createMcpServer")[0]?.args[0]).toEqual({
      name: "Glossary",
      transport: {
        type: "stdio",
        command: "/usr/local/bin/glossary-mcp",
        args: ["--stdio", "--lang=en"],
        cwd: null,
        env: {},
        secretEnv: { API_TOKEN: "tok-123456" },
      },
      idempotencyKey: expect.any(String) as string,
    });
    // The value is cleared from the form and never shown again.
    expect((within(form).getByLabelText("Credential value") as HTMLInputElement).value).toBe("");
    expect(document.body.textContent).not.toContain("tok-123456");
    expect(screen.getByTestId("mcp-announcement").textContent).toBe(
      "Added Glossary. It is off for this project until you allow it.",
    );

    fireEvent.click(within(card).getByRole("button", { name: "Remove Glossary…" }));
    expect(client.callsTo("removeMcpServer")).toEqual([]);
    fireEvent.click(within(card).getByRole("button", { name: "Remove server" }));
    await waitFor(() => expect(within(panel()).queryByTestId(`mcp-server-${serverId}`)).toBeNull());
    expect(client.callsTo("removeMcpServer")).toHaveLength(1);
  });
});

describe("Tool Call activity", () => {
  it("shows the proposal and sends only after approval at the gate", async () => {
    const { client } = await open((fake, snapshot) => {
      fake.mcpServers = [remoteServer("granted")];
      fake.toolCalls = [toolCall(snapshot)];
    });
    const item = await within(panel()).findByTestId("tool-call-call-1");
    expect(within(panel()).getByTestId("tool-calls-waiting").textContent).toBe(
      "1 tool call is waiting for your approval.",
    );
    expect(item.textContent).toContain("publish_summary on Research");
    expect(item.textContent).toContain("Publish the lesson summary");
    expect(item.textContent).toContain("Destination: research.example.test.");
    expect(within(item).getByTestId("tool-call-risk").textContent).toBe("Publishes content");
    expect(JSON.parse(within(item).getByTestId("tool-call-inputs").textContent ?? "")).toEqual({
      title: "Fractions",
      body: "Halves and quarters",
    });
    expect(within(item).getByTestId("tool-call-status").textContent).toBe(
      "Waiting for your approval. Nothing is sent to the server until you approve this call.",
    );

    fireEvent.click(
      within(item).getByRole("button", {
        name: "Approve and send publish_summary to research.example.test",
      }),
    );
    await waitFor(() =>
      expect(within(item).getByTestId("tool-call-status").textContent).toMatch(/^Approved\./),
    );
    expect(client.callsTo("decideToolCall")[0]?.args.slice(1)).toEqual([
      "call-1",
      { decision: "approved", idempotencyKey: expect.any(String) as string },
    ]);
    expect(within(panel()).queryByTestId("tool-calls-waiting")).toBeNull();
  });

  it("denies, cancels, and follows status events, never going back to an older state", async () => {
    const { client, recorder, snapshot } = await open((fake, project) => {
      fake.mcpServers = [remoteServer("granted")];
      fake.toolCalls = [
        toolCall(project),
        toolCall(project, {
          id: "call-2",
          toolName: "search_papers",
          risk: "read_only",
          riskReason: "The server marks this tool as read-only.",
          status: "running",
          redactedInputs: { query: "fractions" },
        }),
      ];
    });
    const first = await within(panel()).findByTestId("tool-call-call-1");
    fireEvent.click(within(first).getByRole("button", { name: "Deny publish_summary" }));
    await waitFor(() =>
      expect(within(first).getByTestId("tool-call-status").textContent).toBe(
        "Denied. You denied this call. Nothing was sent to the server.",
      ),
    );
    expect(screen.getByTestId("mcp-announcement").textContent).toBe(
      "Denied publish_summary. Nothing was sent.",
    );

    const second = within(panel()).getByTestId("tool-call-call-2");
    fireEvent.click(within(second).getByRole("button", { name: "Cancel search_papers" }));
    await waitFor(() =>
      expect(within(second).getByTestId("tool-call-status").textContent).toMatch(/^Cancelled\./),
    );
    expect(within(second).getByRole("alert").textContent).toBe("The call was cancelled.");
    expect(client.callsTo("cancelToolCall")).toHaveLength(1);

    // A late event for an older state is ignored; a newer one is shown.
    const handlers = recorder.connections[0]?.handlers;
    const event = (call: ToolCallRecordV1) => ({
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      eventId: `event-${call.id}-${call.updatedAt}`,
      projectId: snapshot.projectId,
      occurredAt: call.updatedAt,
      type: "mcp.tool_call_changed" as const,
      payload: call,
    });
    act(() => {
      handlers?.onEvent(
        event(
          toolCall(snapshot, {
            id: "call-2",
            status: "running",
            updatedAt: "2025-01-01T00:00:01.000Z",
          }),
        ),
      );
    });
    expect(within(second).getByTestId("tool-call-status").textContent).toMatch(/^Cancelled\./);
    act(() => {
      handlers?.onEvent(
        event(
          toolCall(snapshot, {
            id: "call-3",
            toolName: "lookup",
            status: "failed",
            failureCode: "MCP_TOOL_TIMEOUT",
            failureMessage:
              "The tool did not finish in time. Nothing that depends on it was changed.",
            updatedAt: "2025-01-01T00:00:05.000Z",
          }),
        ),
      );
    });
    const third = within(panel()).getByTestId("tool-call-call-3");
    expect(within(third).getByRole("alert").textContent).toMatch(/did not finish in time/);
    expect(within(third).queryByRole("button")).toBeNull();
  });

  it("holds back plan items that wait for a tool call", async () => {
    await open((fake, snapshot) => {
      const plan: EditPlanV1 = {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        id: "plan-1",
        projectId: snapshot.projectId,
        request: "Add a chapter",
        status: "ready",
        baseRevision: 0,
        items: [
          {
            id: "item-1",
            summary: "Add chapter: Sources",
            reason: "Cites the papers.",
            affectedRange: null,
            command: {
              type: "add_track",
              variantId: snapshot.activeVariantId,
              track: { id: "sources", kind: "graphic", order: 4, rippleEnabled: false },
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
      };
      fake.aiPlans = [plan];
      fake.toolCalls = [toolCall(snapshot, { planId: "plan-1", dependentPlanItemIds: ["item-1"] })];
    });
    showTool("AI plan");
    const item = await screen.findByTestId("plan-item-item-1");
    expect(within(item).getByTestId("item-blocked").textContent).toBe(
      "Waits for the tool call publish_summary (Waiting for your approval). It can be approved after the call succeeds.",
    );
    expect(
      (
        within(item).getByRole("button", {
          name: "Approve: Add chapter: Sources",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    showTool("MCP");
    expect(within(panel()).getByTestId("tool-call-call-1").textContent).toContain(
      "1 proposed change waits for this call.",
    );
  });
});

describe("operation status mapping", () => {
  it("gives every Tool Call state a visible label and a description", () => {
    for (const status of ToolCallStatusSchema.options) {
      const view = toolCallStatusView(status);
      expect(view.label.length).toBeGreaterThan(0);
      expect(view.description.length).toBeGreaterThan(0);
    }
    expect(toolRiskText("read_only")).toBe("Read-only");
  });
});
