import type { ToolCallStatus, ToolRisk } from "@opencut/contracts";

/*
 * Visible labels and accessible descriptions for operation states (Requirement 10.6).
 * Every state maps to a non-empty label and description; the tone drives styling only.
 */

export type StatusTone = "waiting" | "active" | "done" | "stopped" | "failed";

export interface StatusView {
  readonly label: string;
  readonly description: string;
  readonly tone: StatusTone;
}

const TOOL_CALL_STATUS: Readonly<Record<ToolCallStatus, StatusView>> = {
  proposed: {
    label: "Proposed",
    description: "The AI proposed this call. Nothing has been sent.",
    tone: "waiting",
  },
  awaiting_approval: {
    label: "Waiting for your approval",
    description: "Nothing is sent to the server until you approve this call.",
    tone: "waiting",
  },
  approved: {
    label: "Approved",
    description: "Approved and about to be sent to the server.",
    tone: "active",
  },
  running: {
    label: "Running",
    description: "Sent to the server. Waiting for its answer.",
    tone: "active",
  },
  succeeded: {
    label: "Succeeded",
    description: "The server answered. Changes that depend on this call can now be decided.",
    tone: "done",
  },
  denied: {
    label: "Denied",
    description: "You denied this call. Nothing was sent to the server.",
    tone: "stopped",
  },
  failed: {
    label: "Failed",
    description: "The call did not succeed. Nothing that depends on it was changed.",
    tone: "failed",
  },
  cancelled: {
    label: "Cancelled",
    description: "The call was stopped. Nothing that depends on it was changed.",
    tone: "stopped",
  },
};

export function toolCallStatusView(status: ToolCallStatus): StatusView {
  return TOOL_CALL_STATUS[status];
}

const RISK_TEXT: Readonly<Record<ToolRisk, string>> = {
  read_only: "Read-only",
  external_write: "Changes data outside OpenCut",
  upload: "Uploads content",
  purchase: "Spends money",
  publish: "Publishes content",
};

export function toolRiskText(risk: ToolRisk): string {
  return RISK_TEXT[risk];
}
