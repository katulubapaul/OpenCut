import {
  EditPlanV1Schema,
  MediaJobStatusSchema,
  PlanItemDecisionSchema,
  RenderJobV1Schema,
  ToolCallStatusSchema,
  TranscriptionV1Schema,
  type EditPlanV1,
  type TranscriptionV1,
} from "@opencut/contracts";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  INITIAL_EDITOR_STATE,
  type AutosaveStatus,
  type EditorState,
} from "../store/editor-store.js";
import { autosaveStatusText } from "./EditorShell.js";
import { operationStatusView, type Operation, type StatusTone } from "./operation-status.js";
import { planStatusText } from "./PlanDrawer.js";
import { transcriptionStatusText } from "./TranscriptPanel.js";

/*
 * Design Property 12: Operation Status Mapping Is Total (Requirement 10.6).
 *
 * For every valid pending, active, completed, denied, cancelled, stale, or failed state of
 * an AI operation or Tool Call, the UI status mapper shall return a non-empty visible
 * label and an accessibility state description.
 *
 * Statuses are taken from the contract schemas themselves, so a state added to a
 * contract without a mapping fails here. Generated cases cover every operation kind and
 * state, and full records (plans with mixed item decisions, transcriptions with done and
 * failed parts and optional error text, autosave with any failure code) for the longer
 * texts the panels show. Checked: label and description are non-empty, visible, and not
 * just punctuation; the tone is a known one; labels are distinct within a kind, so two
 * states never look the same; and failed states never have a "done" tone.
 */

const AUTOSAVE: readonly AutosaveStatus[] = ["idle", "pending", "saving", "saved", "failed"];
const TONES: readonly StatusTone[] = ["waiting", "active", "done", "stopped", "failed"];

const kinds = {
  ai_plan: EditPlanV1Schema.shape.status.options,
  plan_item: PlanItemDecisionSchema.options,
  tool_call: ToolCallStatusSchema.options,
  media_job: MediaJobStatusSchema.options,
  autosave: AUTOSAVE,
  render: RenderJobV1Schema.shape.status.options,
  transcription: TranscriptionV1Schema.shape.status.options,
} as const;

const operation: fc.Arbitrary<Operation> = fc.oneof(
  ...Object.entries(kinds).map(([kind, statuses]) =>
    fc.constantFrom(...statuses).map((status) => ({ kind, status }) as Operation),
  ),
);

const visible = (text: string) => /[\p{L}\p{N}]/u.test(text) && text.trim() === text;

const range = fc
  .tuple(fc.nat({ max: 60_000_000 }), fc.integer({ min: 1, max: 5_000_000 }))
  .map(([startUs, length]) => ({ startUs, endUs: startUs + length }));

const plan: fc.Arbitrary<EditPlanV1> = fc
  .record({
    status: fc.constantFrom(...kinds.ai_plan),
    decisions: fc.array(fc.constantFrom(...kinds.plan_item), { maxLength: 6 }),
    error: fc.option(
      fc.string({ minLength: 1, maxLength: 80 }).filter((text) => text.trim().length > 0),
      { nil: null },
    ),
  })
  .map(({ status, decisions, error }) => ({
    schemaVersion: 1,
    id: "plan",
    projectId: "project",
    request: "Make it clearer",
    status,
    baseRevision: 0,
    items: decisions.map((decision, index) => ({
      id: `item-${String(index)}`,
      summary: "Change",
      reason: "Clearer.",
      affectedRange: null,
      command: { type: "select_variant", variantId: "v" },
      preconditionRevision: 0,
      decision,
    })),
    omittedItems: [],
    suggestions: [],
    error: error === null ? null : { code: "AI_FAILED", message: error },
    disclosureRecordId: "d",
    providerMetadata: { provider: "fake", model: null, requestId: null, details: {} },
    createdAt: "2025-01-01T00:00:00.000Z",
    updatedAt: "2025-01-01T00:00:00.000Z",
  }));

const transcription: fc.Arbitrary<TranscriptionV1> = fc
  .record({
    status: fc.constantFrom(...kinds.transcription),
    completed: fc.array(range, { maxLength: 3 }),
    failed: fc.array(range, { maxLength: 3 }),
    errorMessage: fc.option(fc.constantFrom("The provider stopped.", "Network error."), {
      nil: null,
    }),
  })
  .map(
    ({ status, completed, failed, errorMessage }) =>
      ({
        status,
        completedRanges: completed,
        failedRanges: failed.map((item) => ({ ...item, code: "X", message: "That part failed." })),
        errorMessage,
      }) as unknown as TranscriptionV1,
  );

describe("Property 12: Operation Status Mapping Is Total", () => {
  it("gives every operation state a visible label and an accessible description", () => {
    fc.assert(
      fc.property(operation, (item) => {
        const view = operationStatusView(item);
        expect(visible(view.label), `${item.kind}/${item.status} label`).toBe(true);
        expect(visible(view.description), `${item.kind}/${item.status} description`).toBe(true);
        expect(TONES).toContain(view.tone);
        if (item.status === "failed") expect(view.tone).toBe("failed");
        if (item.status === "denied" || item.status === "cancelled")
          expect(["stopped", "failed"]).toContain(view.tone);
      }),
      { numRuns: 100 },
    );
  });

  it("keeps the states of one kind distinguishable", () => {
    for (const [kind, statuses] of Object.entries(kinds)) {
      const labels = statuses.map(
        (status) => operationStatusView({ kind, status } as Operation).label,
      );
      expect(new Set(labels).size, kind).toBe(labels.length);
    }
  });

  it("shows non-empty plan, transcription, and autosave texts for any record", () => {
    fc.assert(
      fc.property(
        plan,
        transcription,
        fc.constantFrom(...AUTOSAVE),
        fc.option(fc.constantFrom("STORAGE_FULL", "STORAGE_PERMISSION_DENIED", "SOMETHING_NEW"), {
          nil: null,
        }),
        (planRecord, operationRecord, autosave, failureCode) => {
          expect(visible(planStatusText(planRecord))).toBe(true);
          expect(visible(transcriptionStatusText(operationRecord))).toBe(true);
          const state: EditorState = {
            ...INITIAL_EDITOR_STATE,
            autosave: { status: autosave, snapshotId: null, failureCode },
          };
          expect(visible(autosaveStatusText(state))).toBe(true);
        },
      ),
      { numRuns: 100 },
    );
  });
});
