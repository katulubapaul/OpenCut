import type {
  AiDisclosureResponseV1,
  EditPlanItemV1,
  EditPlanV1,
  TimeRange,
} from "@opencut/contracts";
import { useEffect, useId, useRef, useState } from "react";

import { activeVariant } from "../store/editor-store.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { planItemStatusView, planStatusView, toolCallStatusView } from "./operation-status.js";
import { formatTimecode } from "./timecode.js";

/*
 * The Edit Plan drawer (Requirements 4.1 to 4.6, 10.1, 10.2, 10.4, 10.6).
 *
 * Asking for a plan always shows the destination, content categories, selection, and the
 * exact context before anything is sent. A plan lists every proposed change with its
 * reason and affected range; each can be approved (applied as its own undoable edit) or
 * rejected on its own. Nothing changes until an item is approved.
 */

const CATEGORY_TEXT: Readonly<Record<string, string>> = {
  project_structure: "the timeline structure (track and clip timing, caption text)",
  transcript: "the transcript words on the timeline",
};

export function planStatusText(plan: EditPlanV1): string {
  switch (plan.status) {
    case "draft":
      return "The AI service is making a plan…";
    case "failed":
      // Always name the state; the service's reason follows.
      // The service's reason may carry stray whitespace; trim it so the text reads cleanly.
      return plan.error === null || plan.error.message.trim() === ""
        ? "No plan could be made. Nothing was changed."
        : `No plan could be made: ${plan.error.message.trim()}`;
    case "ready": {
      const pending = plan.items.filter((item) => item.decision === "pending").length;
      return `Plan ready: ${String(pending)} proposed change${pending === 1 ? "" : "s"} waiting for your decision.`;
    }
    case "partially_applied": {
      const pending = plan.items.filter((item) => item.decision === "pending").length;
      const applied = plan.items.filter((item) => item.decision === "applied").length;
      return `${String(applied)} applied, ${String(pending)} still waiting for your decision.`;
    }
    case "applied":
      return `Plan finished: ${String(plan.items.filter((item) => item.decision === "applied").length)} applied.`;
    case "cancelled":
      return plan.items.some((item) => item.decision === "stale")
        ? "Plan out of date: the timeline changed, so nothing more can be applied. Ask for a new plan."
        : "Plan finished: no changes were applied.";
  }
}

export function itemRangeText(range: TimeRange | null): string {
  return range === null
    ? "Affects the whole project"
    : `Affects ${formatTimecode(range.startUs)} to ${formatTimecode(range.endUs)}`;
}

/** Time ranges of the selected clips, merged. Empty when nothing is selected. */
function selectedRanges(
  clips: readonly { trackId: string; clipId: string }[],
  variant: ReturnType<typeof activeVariant>,
): TimeRange[] {
  const ranges = clips.flatMap((ref) => {
    const clip = variant?.tracks
      .find((track) => track.id === ref.trackId)
      ?.clips.find((item) => item.id === ref.clipId);
    return clip === undefined
      ? []
      : [{ startUs: clip.timelineStartUs, endUs: clip.timelineStartUs + clip.timelineDurationUs }];
  });
  const sorted = [...ranges].sort((a, b) => a.startUs - b.startUs);
  const merged: TimeRange[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && range.startUs <= last.endUs)
      last.endUs = Math.max(last.endUs, range.endUs);
    else merged.push({ ...range });
  }
  return merged;
}

function RequestForm() {
  const { store } = useEditor();
  const providers = useEditorState((state) => state.ai.providers);
  const selection = useEditorState((state) => state.selection.clips);
  const snapshot = useEditorState((state) => state.project.snapshot);
  const [request, setRequest] = useState("");
  const [providerId, setProviderId] = useState("");
  const [limit, setLimit] = useState(false);
  const [pending, setPending] = useState<AiDisclosureResponseV1 | null>(null);
  const [busy, setBusy] = useState(false);
  const ids = { request: useId(), provider: useId(), limit: useId() };
  const confirmRef = useRef<HTMLButtonElement>(null);
  const reviewRef = useRef<HTMLButtonElement>(null);
  const wasPending = useRef(false);

  useEffect(() => {
    if (store.getState().ai.providers.status === "idle") void store.loadAiProviders();
  }, [store]);
  useEffect(() => {
    if (pending !== null) {
      wasPending.current = true;
      confirmRef.current?.focus();
    } else if (wasPending.current) {
      // Back from the confirmation: focus the button that opened it.
      wasPending.current = false;
      reviewRef.current?.focus();
    }
  }, [pending]);

  const provider =
    providers.items.find((item) => item.id === providerId) ?? providers.items[0] ?? null;
  const ranges = limit ? selectedRanges(selection, activeVariant(snapshot)) : [];

  if (providers.status === "ready" && providers.items.length === 0) {
    return (
      <p role="status">No AI service is configured, so plans are unavailable. Nothing was sent.</p>
    );
  }
  if (provider === null) return <p role="status">Loading AI services…</p>;

  if (pending !== null) {
    const { disclosure, firstTransfer } = pending;
    const what = disclosure.contentCategories
      .map((category) => CATEGORY_TEXT[category] ?? category)
      .join(" and ");
    const where =
      disclosure.selectedRanges.length === 0
        ? "the whole timeline"
        : disclosure.selectedRanges
            .map((range) => `${formatTimecode(range.startUs)} to ${formatTimecode(range.endUs)}`)
            .join(", ");
    return (
      <div role="group" aria-label="Confirm AI request" className="plan-confirm">
        {firstTransfer ? (
          <p role="alert">
            This is the first time this project sends content to {disclosure.destination}.
          </p>
        ) : null}
        <p data-testid="ai-disclosure">
          {provider.location === "local"
            ? `Your request and ${what} for ${where} stay on this computer and are processed by ${provider.name}. Nothing is sent over the network.`
            : `Your request and ${what} for ${where} will be sent to ${disclosure.destination} (${provider.name}). The project name, file names and paths are not sent.`}
        </p>
        <details>
          <summary>Show exactly what is sent</summary>
          <pre className="plan-context">{disclosure.contextPreview}</pre>
        </details>
        <button
          ref={confirmRef}
          type="button"
          disabled={busy}
          onClick={() => {
            setBusy(true);
            void store.startAiPlan(disclosure, request).then((plan) => {
              setBusy(false);
              if (plan !== null) {
                setPending(null);
                setRequest("");
              }
            });
          }}
        >
          Send and ask for a plan
        </button>{" "}
        <button type="button" onClick={() => setPending(null)}>
          Cancel
        </button>
      </div>
    );
  }

  return (
    <form
      className="panel-card"
      aria-label="Ask for an edit plan"
      onSubmit={(event) => {
        event.preventDefault();
        if (request.trim().length === 0) return;
        setBusy(true);
        void store.prepareAiPlan(provider.id, ranges).then((result) => {
          setBusy(false);
          setPending(result);
        });
      }}
    >
      <div className="field">
        <label htmlFor={ids.request}>What should change?</label>
        <textarea
          id={ids.request}
          rows={3}
          value={request}
          maxLength={2000}
          placeholder="For example: remove long pauses and add chapters"
          onChange={(event) => setRequest(event.target.value)}
        />
      </div>
      <div className="field">
        <label htmlFor={ids.provider}>AI service</label>
        <select
          id={ids.provider}
          value={provider.id}
          onChange={(event) => setProviderId(event.target.value)}
        >
          {providers.items.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name} ({item.destination})
            </option>
          ))}
        </select>
      </div>
      <div className="field field-inline">
        <input
          id={ids.limit}
          type="checkbox"
          checked={limit}
          disabled={selection.length === 0}
          onChange={(event) => setLimit(event.target.checked)}
        />
        <label htmlFor={ids.limit}>Only the selected clips</label>
      </div>
      <div className="actions">
        <button ref={reviewRef} type="submit" disabled={busy || request.trim().length === 0}>
          Review what will be sent
        </button>
      </div>
    </form>
  );
}

function PlanItem({ plan, item }: { plan: EditPlanV1; item: EditPlanItemV1 }) {
  const { store } = useEditor();
  const [busy, setBusy] = useState(false);
  const toolCalls = useEditorState((state) => state.mcp.toolCalls);
  const blocking = toolCalls.filter(
    (call) =>
      call.planId === plan.id &&
      call.dependentPlanItemIds.includes(item.id) &&
      call.status !== "succeeded",
  );
  const decided = item.decision !== "pending";
  const stateRef = useRef<HTMLSpanElement>(null);
  const decide = (decision: "approved" | "rejected") => {
    setBusy(true);
    void store.decideAiItem(plan.id, item.id, decision).then(() => {
      setBusy(false);
      // The decided item's buttons are disabled; move focus to its new state.
      stateRef.current?.focus();
    });
  };
  return (
    <li className="plan-item" data-decision={item.decision} data-testid={`plan-item-${item.id}`}>
      <strong>{item.summary}</strong>
      <p>{item.reason}</p>
      <p className="hint">
        {itemRangeText(item.affectedRange)}.{" "}
        <span
          ref={stateRef}
          tabIndex={-1}
          data-testid="item-state"
          data-tone={planItemStatusView(item.decision).tone}
        >
          {planItemStatusView(item.decision).label}
        </span>
        <span className="visually-hidden">. {planItemStatusView(item.decision).description}</span>
      </p>
      {decided || blocking.length === 0 ? null : (
        <p className="hint" data-testid="item-blocked">
          Waits for{" "}
          {blocking
            .map(
              (call) => `the tool call ${call.toolName} (${toolCallStatusView(call.status).label})`,
            )
            .join(", ")}
          . It can be approved after the call succeeds.
        </p>
      )}
      <button
        type="button"
        disabled={decided || busy || blocking.length > 0}
        aria-label={`Approve: ${item.summary}`}
        onClick={() => decide("approved")}
      >
        Approve
      </button>{" "}
      <button
        type="button"
        disabled={decided || busy}
        aria-label={`Reject: ${item.summary}`}
        onClick={() => decide("rejected")}
      >
        Reject
      </button>
    </li>
  );
}

function PlanView({ plan }: { plan: EditPlanV1 }) {
  const { store } = useEditor();
  const stale = plan.items.some((item) => item.decision === "stale");
  return (
    <article aria-label={`Edit plan: ${plan.request}`} className="plan">
      <p>
        <strong>Request:</strong> {plan.request}
      </p>
      <p
        role="status"
        aria-live="polite"
        data-testid="plan-status"
        data-tone={planStatusView(plan.status).tone}
      >
        {planStatusText(plan)}
      </p>
      {plan.status === "failed" ? <p role="alert">{plan.error?.message}</p> : null}
      {stale && plan.status !== "cancelled" ? (
        <p role="alert">
          Some changes are out of date because the timeline changed. Ask for a new plan.
        </p>
      ) : null}
      {plan.items.length === 0 ? null : (
        <ul aria-label="Proposed changes" className="plan-items">
          {plan.items.map((item) => (
            <PlanItem key={item.id} plan={plan} item={item} />
          ))}
        </ul>
      )}
      {plan.omittedItems.length === 0 ? null : (
        <details>
          <summary>
            {plan.omittedItems.length} proposed change
            {plan.omittedItems.length === 1 ? " was" : "s were"} left out
          </summary>
          <ul aria-label="Changes left out">
            {plan.omittedItems.map((item) => (
              <li key={item.index}>{item.message}</li>
            ))}
          </ul>
        </details>
      )}
      {plan.suggestions.length === 0 ? null : (
        <section aria-label="Suggestions">
          <h4>Suggestions</h4>
          <p className="hint">These do not change the project.</p>
          <ul aria-label="B-roll suggestions">
            {plan.suggestions.map((suggestion) => (
              <li key={`${String(suggestion.range.startUs)}-${suggestion.query}`}>
                Search for “{suggestion.query}” ({formatTimecode(suggestion.range.startUs)} to{" "}
                {formatTimecode(suggestion.range.endUs)}). {suggestion.reason}{" "}
                <button type="button" onClick={() => store.setPlayhead(suggestion.range.startUs)}>
                  Go to {formatTimecode(suggestion.range.startUs)}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </article>
  );
}

export function PlanDrawer() {
  const plans = useEditorState((state) => state.ai.plans);
  const latest = plans.at(-1);
  return (
    <section aria-labelledby="plan-heading" className="plan-drawer">
      <h3 id="plan-heading">AI edit plan</h3>
      <RequestForm />
      {latest === undefined ? (
        <p className="hint">
          No plan yet. Describe what should change, review what will be sent, and decide on each
          proposed change.
        </p>
      ) : (
        <div className="panel-card plan-result">
          <PlanView plan={latest} />
        </div>
      )}
    </section>
  );
}
