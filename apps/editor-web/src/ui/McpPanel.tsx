import type { McpProjectServerV1, ToolCallRecordV1 } from "@opencut/contracts";
import { useEffect, useId, useRef, useState } from "react";

import { useEditor, useEditorState } from "./editor-context.js";
import { toolCallStatusView, toolRiskText } from "./operation-status.js";

/*
 * MCP settings and activity (Requirements 5.1–5.3, 10.3, 10.6).
 *
 * Servers are off in every Project until the Creator allows them; allowing first shows
 * where tool inputs will go. An allowed server's tools are listed with their declared
 * purposes. Turning a server off stops further calls at once.
 *
 * The activity list shows every Tool Call with its server, destination, tool, purpose,
 * exact inputs, risk, and current status. Sensitive calls wait at an Approval Gate: the
 * inputs shown are exactly what is sent on approval, and nothing is sent on denial.
 * Tool results are untrusted and shown as plain text only.
 */

const CONSENT_TEXT: Readonly<Record<McpProjectServerV1["consent"], string>> = {
  not_granted: "Off for this project",
  granted: "Allowed for this project",
  revoked: "Turned off for this project",
};

const CONNECTION_TEXT: Readonly<Record<McpProjectServerV1["connection"], string>> = {
  disconnected: "Not connected",
  connecting: "Connecting…",
  connected: "Connected",
  failed: "Connection failed",
};

function destinationSentence(entry: McpProjectServerV1): string {
  return entry.server.location === "local"
    ? `Tool inputs stay on this computer. Destination: ${entry.server.destination}.`
    : `Tool inputs are sent over the network to ${entry.server.destination}.`;
}

function ServerCard({ entry }: { entry: McpProjectServerV1 }) {
  const { store } = useEditor();
  const [confirming, setConfirming] = useState<"allow" | "remove" | null>(null);
  const [busy, setBusy] = useState(false);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const cardRef = useRef<HTMLLIElement>(null);
  const opened = useRef<"allow" | "remove" | null>(null);
  const { server } = entry;
  const granted = entry.consent === "granted";

  useEffect(() => {
    if (confirming !== null) {
      opened.current = confirming;
      confirmRef.current?.focus();
      return;
    }
    // A confirmation closed: give focus back to the button that opened it (or the
    // card's first control when that button is gone), never to the page body.
    if (opened.current === null) return;
    const card = cardRef.current;
    const opener = card?.querySelector<HTMLButtonElement>(
      opened.current === "remove" ? "[data-opener=remove]" : "[data-opener=allow]",
    );
    (opener ?? card?.querySelector<HTMLButtonElement>("button:not([disabled])"))?.focus();
    opened.current = null;
  }, [confirming]);

  const run = (work: () => Promise<boolean>) => {
    setBusy(true);
    void work().then(() => {
      setBusy(false);
      setConfirming(null);
    });
  };

  return (
    <li
      ref={cardRef}
      className="mcp-server"
      data-testid={`mcp-server-${server.id}`}
      data-consent={entry.consent}
    >
      <strong>{server.name}</strong>{" "}
      <span className="hint">({server.location === "local" ? "on this computer" : "remote"})</span>
      <p>{destinationSentence(entry)}</p>
      <p className="hint">
        <span data-testid="mcp-consent">{CONSENT_TEXT[entry.consent]}</span>.{" "}
        {granted ? CONNECTION_TEXT[entry.connection] : null}
      </p>
      {server.lastError === null ? null : <p role="alert">{server.lastError.message}</p>}
      {confirming === "allow" ? (
        <div role="group" aria-label={`Allow ${server.name}`} className="mcp-confirm">
          <p data-testid="mcp-consent-disclosure">
            {destinationSentence(entry)} When the AI proposes a call to this server, you see its
            tool, purpose, and inputs first. Calls that upload content, change data, spend money, or
            publish wait for your approval; read-only calls run when proposed.
          </p>
          <button
            ref={confirmRef}
            type="button"
            disabled={busy}
            onClick={() => run(() => store.setMcpConsent(server.id, "grant"))}
          >
            Allow for this project
          </button>{" "}
          <button type="button" onClick={() => setConfirming(null)}>
            Cancel
          </button>
        </div>
      ) : confirming === "remove" ? (
        <div role="group" aria-label={`Remove ${server.name}`} className="mcp-confirm">
          <p>
            Removing {server.name} deletes its saved credentials and turns it off in every project.
            Calls still waiting for it will fail.
          </p>
          <button
            ref={confirmRef}
            type="button"
            disabled={busy}
            onClick={() => run(() => store.removeMcpServer(server.id))}
          >
            Remove server
          </button>{" "}
          <button type="button" onClick={() => setConfirming(null)}>
            Cancel
          </button>
        </div>
      ) : (
        <p>
          {granted ? (
            <>
              <button
                type="button"
                disabled={busy}
                onClick={() => run(() => store.discoverMcpTools(server.id))}
              >
                Find tools
              </button>{" "}
              <button
                type="button"
                disabled={busy}
                aria-label={`Turn off ${server.name} for this project`}
                onClick={() => run(() => store.setMcpConsent(server.id, "revoke"))}
              >
                Turn off
              </button>
            </>
          ) : (
            <button
              type="button"
              data-opener="allow"
              aria-label={`Allow ${server.name} for this project…`}
              onClick={() => setConfirming("allow")}
            >
              Allow…
            </button>
          )}{" "}
          <button
            type="button"
            data-opener="remove"
            aria-label={`Remove ${server.name}…`}
            onClick={() => setConfirming("remove")}
          >
            Remove…
          </button>
        </p>
      )}
      {server.toolsDiscoveredAt === null ? (
        <p className="hint">
          {granted
            ? "Tools not listed yet. Choose Find tools."
            : "Allow the server to see its tools."}
        </p>
      ) : server.tools.length === 0 ? (
        <p className="hint">The server offers no tools.</p>
      ) : (
        <ul aria-label={`Tools of ${server.name}`} className="mcp-tools">
          {server.tools.map((tool) => (
            <li key={tool.name}>
              <code>{tool.name}</code>: {tool.purpose}
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

function parseLines(text: string): string[] {
  return text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function AddServerForm() {
  const { store } = useEditor();
  const [type, setType] = useState<"stdio" | "http">("stdio");
  const [name, setName] = useState("");
  const [command, setCommand] = useState("");
  const [args, setArgs] = useState("");
  const [url, setUrl] = useState("");
  const [secretName, setSecretName] = useState("");
  const [secretValue, setSecretValue] = useState("");
  const [busy, setBusy] = useState(false);
  const ids = {
    name: useId(),
    type: useId(),
    command: useId(),
    args: useId(),
    url: useId(),
    secretName: useId(),
    secretValue: useId(),
  };
  const target = type === "stdio" ? command.trim() : url.trim();
  const secret =
    secretName.trim().length > 0 && secretValue.length > 0
      ? { [secretName.trim()]: secretValue }
      : {};

  return (
    <details className="mcp-add">
      <summary>Add an MCP server</summary>
      <form
        aria-label="Add an MCP server"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim().length === 0 || target.length === 0) return;
          setBusy(true);
          void store
            .addMcpServer({
              name: name.trim(),
              transport:
                type === "stdio"
                  ? {
                      type,
                      command: target,
                      args: parseLines(args),
                      cwd: null,
                      env: {},
                      secretEnv: secret,
                    }
                  : { type, url: target, headers: {}, secretHeaders: secret },
            })
            .then((added) => {
              setBusy(false);
              if (added) {
                setName("");
                setCommand("");
                setArgs("");
                setUrl("");
                setSecretName("");
                setSecretValue("");
              }
            });
        }}
      >
        <label htmlFor={ids.name}>Name</label>
        <input
          id={ids.name}
          value={name}
          maxLength={120}
          onChange={(event) => setName(event.target.value)}
        />
        <label htmlFor={ids.type}>Connection</label>
        <select
          id={ids.type}
          value={type}
          onChange={(event) => setType(event.target.value as "stdio" | "http")}
        >
          <option value="stdio">Program on this computer</option>
          <option value="http">Remote server (HTTPS)</option>
        </select>
        {type === "stdio" ? (
          <>
            <label htmlFor={ids.command}>Program (absolute path)</label>
            <input
              id={ids.command}
              value={command}
              onChange={(event) => setCommand(event.target.value)}
            />
            <label htmlFor={ids.args}>Arguments, one per line</label>
            <textarea
              id={ids.args}
              rows={2}
              value={args}
              onChange={(event) => setArgs(event.target.value)}
            />
          </>
        ) : (
          <>
            <label htmlFor={ids.url}>Server URL</label>
            <input
              id={ids.url}
              type="url"
              value={url}
              onChange={(event) => setUrl(event.target.value)}
            />
          </>
        )}
        <label htmlFor={ids.secretName}>
          {type === "stdio"
            ? "Credential environment variable (optional)"
            : "Credential header (optional)"}
        </label>
        <input
          id={ids.secretName}
          value={secretName}
          placeholder={type === "stdio" ? "API_TOKEN" : "Authorization"}
          onChange={(event) => setSecretName(event.target.value)}
        />
        <label htmlFor={ids.secretValue}>Credential value</label>
        <input
          id={ids.secretValue}
          type="password"
          autoComplete="off"
          value={secretValue}
          onChange={(event) => setSecretValue(event.target.value)}
        />
        <p className="hint">
          The credential is saved in your system&apos;s credential store. OpenCut never shows it
          again and never puts it in projects, plans, or tool call history.
        </p>
        <button type="submit" disabled={busy || name.trim().length === 0 || target.length === 0}>
          Add server
        </button>
      </form>
    </details>
  );
}

function ToolCallItem({ call }: { call: ToolCallRecordV1 }) {
  const { store } = useEditor();
  const [busy, setBusy] = useState(false);
  const status = toolCallStatusView(call.status);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const run = (work: () => Promise<boolean>) => {
    setBusy(true);
    void work().then(() => {
      setBusy(false);
      // The buttons that had focus are gone; keep focus on this call's new status.
      statusRef.current?.focus();
    });
  };
  const statusId = useId();
  const waiting = call.status === "awaiting_approval";
  const stoppable = call.status === "approved" || call.status === "running" || waiting;
  return (
    <li
      className="tool-call"
      data-status={call.status}
      data-testid={`tool-call-${call.id}`}
      aria-describedby={statusId}
    >
      <strong>
        {call.toolName} on {call.serverName}
      </strong>
      <p>{call.purpose}</p>
      <p className="hint">
        Destination: {call.destination}. Risk:{" "}
        <span data-testid="tool-call-risk">{toolRiskText(call.risk)}</span>. {call.riskReason}
      </p>
      <p
        ref={statusRef}
        tabIndex={-1}
        role="status"
        aria-live="polite"
        id={statusId}
        data-testid="tool-call-status"
      >
        {status.label}. {status.description}
      </p>
      {call.failureMessage === null ? null : <p role="alert">{call.failureMessage}</p>}
      {call.dependentPlanItemIds.length === 0 ? null : (
        <p className="hint">
          {call.dependentPlanItemIds.length} proposed change
          {call.dependentPlanItemIds.length === 1 ? " waits" : "s wait"} for this call.
        </p>
      )}
      <details open={waiting}>
        <summary>{waiting ? "Inputs that will be sent" : "Inputs"}</summary>
        <pre className="tool-call-inputs" data-testid="tool-call-inputs">
          {JSON.stringify(call.redactedInputs, null, 2)}
        </pre>
      </details>
      {call.result === null ? null : (
        <details>
          <summary>Result from the server</summary>
          <pre className="tool-call-result">{JSON.stringify(call.result, null, 2)}</pre>
        </details>
      )}
      {waiting ? (
        <div role="group" aria-label={`Approval for ${call.toolName}`}>
          <button
            type="button"
            disabled={busy}
            aria-label={`Approve and send ${call.toolName} to ${call.destination}`}
            onClick={() => run(() => store.decideToolCall(call.id, "approved"))}
          >
            Approve and send
          </button>{" "}
          <button
            type="button"
            disabled={busy}
            aria-label={`Deny ${call.toolName}`}
            onClick={() => run(() => store.decideToolCall(call.id, "denied"))}
          >
            Deny
          </button>
        </div>
      ) : stoppable ? (
        <button
          type="button"
          disabled={busy}
          aria-label={`Cancel ${call.toolName}`}
          onClick={() => run(() => store.cancelToolCall(call.id))}
        >
          Cancel
        </button>
      ) : null}
    </li>
  );
}

export function McpPanel() {
  const { store } = useEditor();
  const projectId = useEditorState((state) => state.project.snapshot?.projectId ?? null);
  const mcp = useEditorState((state) => state.mcp);

  useEffect(() => {
    if (projectId !== null) void store.loadMcpServers();
  }, [store, projectId]);

  const calls = [...mcp.toolCalls].reverse();
  const waiting = mcp.toolCalls.filter((call) => call.status === "awaiting_approval").length;

  return (
    <section aria-labelledby="mcp-heading" className="mcp-panel">
      <h3 id="mcp-heading">MCP tools</h3>
      <p role="status" aria-live="polite" data-testid="mcp-announcement">
        {mcp.announcement ?? ""}
      </p>
      <div className="panel-card">
        <h4>Servers</h4>
        {mcp.servers.status === "loading" && mcp.servers.items.length === 0 ? (
          <p role="status">Loading MCP servers…</p>
        ) : mcp.servers.items.length === 0 ? (
          <p className="hint">No MCP servers yet. Add one to let the AI use outside tools.</p>
        ) : (
          <ul aria-label="MCP servers" className="mcp-servers">
            {mcp.servers.items.map((entry) => (
              <ServerCard key={entry.server.id} entry={entry} />
            ))}
          </ul>
        )}
        <AddServerForm />
      </div>
      <div className="panel-card">
        <h4>Tool call activity</h4>
        {waiting === 0 ? null : (
          <p role="alert" data-testid="tool-calls-waiting">
            {waiting} tool call{waiting === 1 ? " is" : "s are"} waiting for your approval.
          </p>
        )}
        {calls.length === 0 ? (
          <p className="hint">No tool calls yet.</p>
        ) : (
          <ul aria-label="Tool calls" className="tool-calls">
            {calls.map((call) => (
              <ToolCallItem key={call.id} call={call} />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
