import type {
  EditPlanItemV1,
  EditPlanV1,
  MediaJobV1,
  RenderJobV1,
  ToolCallStatus,
  ToolRisk,
  TranscriptionV1,
} from "@opencut/contracts";

import type { AutosaveStatus } from "../store/editor-store.js";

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

const RENDER_STATUS: Readonly<Record<RenderJobV1["status"], StatusView>> = {
  queued: {
    label: "Waiting",
    description: "Waiting for earlier exports to finish.",
    tone: "waiting",
  },
  preparing: {
    label: "Preparing",
    description: "Checking the timeline and media before rendering.",
    tone: "active",
  },
  rendering: {
    label: "Rendering",
    description: "Encoding the video. You can keep editing.",
    tone: "active",
  },
  verifying: {
    label: "Checking the file",
    description: "Making sure the finished file matches the preset.",
    tone: "active",
  },
  completed: { label: "Finished", description: "The video is ready.", tone: "done" },
  failed: {
    label: "Failed",
    description: "The export did not finish. Your project is unchanged.",
    tone: "failed",
  },
  cancelled: {
    label: "Cancelled",
    description: "The export was stopped. Your project is unchanged.",
    tone: "stopped",
  },
};

export function renderStatusView(status: RenderJobV1["status"]): StatusView {
  return RENDER_STATUS[status];
}

const PLAN_STATUS: Readonly<Record<EditPlanV1["status"], StatusView>> = {
  draft: {
    label: "Making a plan",
    description: "The AI service is preparing proposed changes. Nothing has changed yet.",
    tone: "active",
  },
  ready: {
    label: "Ready for review",
    description: "Proposed changes are waiting for your decision. Nothing has changed yet.",
    tone: "waiting",
  },
  partially_applied: {
    label: "Partly applied",
    description: "Some changes are applied; others still wait for your decision.",
    tone: "active",
  },
  applied: {
    label: "Finished",
    description: "You decided on every change; the approved ones are applied.",
    tone: "done",
  },
  cancelled: {
    label: "Closed",
    description: "No more changes from this plan can be applied.",
    tone: "stopped",
  },
  failed: {
    label: "Failed",
    description: "No plan could be made. Nothing was changed.",
    tone: "failed",
  },
};

export function planStatusView(status: EditPlanV1["status"]): StatusView {
  return PLAN_STATUS[status];
}

const PLAN_ITEM_STATUS: Readonly<Record<EditPlanItemV1["decision"], StatusView>> = {
  pending: {
    label: "Waiting for your decision",
    description: "Approve to apply this change, or reject it.",
    tone: "waiting",
  },
  approved: { label: "Approved", description: "Approved and being applied.", tone: "active" },
  applied: {
    label: "Applied",
    description: "Applied as its own edit. You can undo it.",
    tone: "done",
  },
  rejected: {
    label: "Rejected",
    description: "Rejected. The project was not changed by it.",
    tone: "stopped",
  },
  stale: {
    label: "Out of date",
    description:
      "The timeline changed after the plan was made, so this change can no longer be applied.",
    tone: "failed",
  },
};

export function planItemStatusView(decision: EditPlanItemV1["decision"]): StatusView {
  return PLAN_ITEM_STATUS[decision];
}

const MEDIA_OPERATION_TEXT: Readonly<Record<MediaJobV1["operation"], string>> = {
  probe: "media check",
  proxy: "preview copy",
  thumbnail: "thumbnail",
  waveform: "waveform",
  audio_extraction: "audio for transcription",
  transcription: "transcription",
};

export function mediaOperationText(operation: MediaJobV1["operation"]): string {
  return MEDIA_OPERATION_TEXT[operation];
}

const MEDIA_JOB_STATUS: Readonly<Record<MediaJobV1["status"], StatusView>> = {
  queued: {
    label: "Waiting",
    description:
      "Waiting for other media work to finish. Preview uses the original file meanwhile.",
    tone: "waiting",
  },
  running: {
    label: "Working",
    description: "Being made on this computer. Preview uses the original file meanwhile.",
    tone: "active",
  },
  completed: { label: "Ready", description: "Ready to use.", tone: "done" },
  failed: {
    label: "Failed",
    description: "Could not be made. Preview keeps using the original file.",
    tone: "failed",
  },
  cancelled: {
    label: "Cancelled",
    description: "Stopped. Preview keeps using the original file.",
    tone: "stopped",
  },
};

export function mediaJobStatusView(status: MediaJobV1["status"]): StatusView {
  return MEDIA_JOB_STATUS[status];
}

const AUTOSAVE_STATUS: Readonly<Record<AutosaveStatus, StatusView>> = {
  idle: {
    label: "Autosave on",
    description: "Your work is saved automatically after a short pause.",
    tone: "done",
  },
  pending: {
    label: "Autosave pending",
    description: "Changes will be saved automatically after a short pause.",
    tone: "waiting",
  },
  saving: { label: "Autosaving", description: "Saving a recovery copy now.", tone: "active" },
  saved: {
    label: "Autosaved",
    description: "A recovery copy of your latest changes is saved.",
    tone: "done",
  },
  failed: {
    label: "Autosave failed",
    description: "Your edits are kept and autosave will retry.",
    tone: "failed",
  },
};

export function autosaveStatusView(status: AutosaveStatus): StatusView {
  return AUTOSAVE_STATUS[status];
}

const TRANSCRIPTION_STATUS: Readonly<Record<TranscriptionV1["status"], StatusView>> = {
  queued: { label: "Waiting", description: "Transcription is waiting to start.", tone: "waiting" },
  extracting_audio: {
    label: "Preparing audio",
    description: "Preparing the audio on this computer.",
    tone: "active",
  },
  transcribing: {
    label: "Transcribing",
    description: "The transcription service is working.",
    tone: "active",
  },
  completed: { label: "Finished", description: "The transcript is ready.", tone: "done" },
  partial: {
    label: "Partly finished",
    description: "Some parts could not be transcribed; the rest is ready.",
    tone: "failed",
  },
  failed: {
    label: "Failed",
    description: "No part could be transcribed. The project is unchanged.",
    tone: "failed",
  },
};

export function transcriptionStatusView(status: TranscriptionV1["status"]): StatusView {
  return TRANSCRIPTION_STATUS[status];
}

/** Every operation whose state the editor shows (Requirement 10.6, Design Property 12). */
export type Operation =
  | { readonly kind: "ai_plan"; readonly status: EditPlanV1["status"] }
  | { readonly kind: "plan_item"; readonly status: EditPlanItemV1["decision"] }
  | { readonly kind: "tool_call"; readonly status: ToolCallStatus }
  | { readonly kind: "media_job"; readonly status: MediaJobV1["status"] }
  | { readonly kind: "autosave"; readonly status: AutosaveStatus }
  | { readonly kind: "render"; readonly status: RenderJobV1["status"] }
  | { readonly kind: "transcription"; readonly status: TranscriptionV1["status"] };

export function operationStatusView(operation: Operation): StatusView {
  switch (operation.kind) {
    case "ai_plan":
      return planStatusView(operation.status);
    case "plan_item":
      return planItemStatusView(operation.status);
    case "tool_call":
      return toolCallStatusView(operation.status);
    case "media_job":
      return mediaJobStatusView(operation.status);
    case "autosave":
      return autosaveStatusView(operation.status);
    case "render":
      return renderStatusView(operation.status);
    case "transcription":
      return transcriptionStatusView(operation.status);
  }
}
