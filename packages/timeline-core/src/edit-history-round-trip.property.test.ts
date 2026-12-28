import { describe, expect, it } from "vitest";
import * as fc from "fast-check";

import {
  CommandEnvelopeV1Schema,
  type ClipV1,
  type CommandEnvelopeV1,
  type EditCommandV1,
  type ProjectSnapshotV1,
} from "@opencut/contracts";
import { editScenarioArbitrary } from "@opencut/test-fixtures";

import {
  appendHistoryEntry,
  applyCommand,
  canRedo,
  canUndo,
  initializeEditHistory,
  projectSnapshotsEqual,
  redo,
  undo,
  validateEditCommand,
  type EditHistoryState,
} from "./index.js";

const APPLIED_AT = "2025-01-02T03:04:05.000Z";
// 250 cases take about 2.5 s alone and can exceed vitest's 5 s default under full parallel runs.
const PROPERTY_TIMEOUT_MS = 30_000;

/**
 * Abstract edit steps. Clip targets are resolved by index against the current
 * snapshot so every generated step can be turned into a concrete command.
 */
type EditStep =
  | { type: "move"; clipPick: number; timelineStartUs: number }
  | { type: "duplicate"; clipPick: number; timelineStartUs: number }
  | { type: "trim"; clipPick: number; startPercent: number; endPercent: number }
  | { type: "split"; clipPick: number; atPercent: number }
  | { type: "delete"; clipPick: number }
  | { type: "remove_range"; startPercent: number; lengthPercent: number }
  | { type: "set_aspect_ratio"; aspectRatio: "16:9" | "9:16" }
  | { type: "create_variant"; aspectRatio: "16:9" | "9:16" };

const pickArbitrary = fc.nat({ max: 1_000 });
const percentArbitrary = fc.integer({ min: 0, max: 100 });
const aspectRatioArbitrary = fc.constantFrom("16:9" as const, "9:16" as const);

const editStepArbitrary: fc.Arbitrary<EditStep> = fc.oneof(
  fc.record({
    type: fc.constant("move" as const),
    clipPick: pickArbitrary,
    timelineStartUs: fc.integer({ min: 0, max: 20_000_000 }),
  }),
  fc.record({
    type: fc.constant("duplicate" as const),
    clipPick: pickArbitrary,
    timelineStartUs: fc.integer({ min: 0, max: 20_000_000 }),
  }),
  fc.record({
    type: fc.constant("trim" as const),
    clipPick: pickArbitrary,
    startPercent: fc.integer({ min: 0, max: 40 }),
    endPercent: fc.integer({ min: 0, max: 40 }),
  }),
  fc.record({
    type: fc.constant("split" as const),
    clipPick: pickArbitrary,
    atPercent: fc.integer({ min: 1, max: 99 }),
  }),
  fc.record({ type: fc.constant("delete" as const), clipPick: pickArbitrary }),
  fc.record({
    type: fc.constant("remove_range" as const),
    startPercent: percentArbitrary,
    lengthPercent: fc.integer({ min: 1, max: 50 }),
  }),
  fc.record({ type: fc.constant("set_aspect_ratio" as const), aspectRatio: aspectRatioArbitrary }),
  fc.record({ type: fc.constant("create_variant" as const), aspectRatio: aspectRatioArbitrary }),
);

const scenarioArbitrary = fc.record({
  base: editScenarioArbitrary,
  steps: fc.array(editStepArbitrary, { minLength: 1, maxLength: 12 }),
});

interface ClipTarget {
  trackId: string;
  clip: ClipV1;
}

function clipTargets(snapshot: ProjectSnapshotV1): ClipTarget[] {
  const variant = snapshot.variants[snapshot.activeVariantId];
  if (variant === undefined) throw new Error("Active variant is missing");
  return variant.tracks.flatMap((track) =>
    track.clips.map((clip) => ({ trackId: track.id, clip })),
  );
}

function percentOf(valueUs: number, percent: number): number {
  return Math.floor((valueUs * percent) / 100);
}

function commandForStep(
  snapshot: ProjectSnapshotV1,
  step: EditStep,
  stepIndex: number,
): EditCommandV1 | null {
  const variantId = snapshot.activeVariantId;
  const variant = snapshot.variants[variantId]!;
  const targets = clipTargets(snapshot);
  const target =
    "clipPick" in step && targets.length > 0 ? targets[step.clipPick % targets.length]! : null;

  switch (step.type) {
    case "move":
      if (target === null) return null;
      return {
        type: "move_clip",
        variantId,
        sourceTrackId: target.trackId,
        targetTrackId: target.trackId,
        clipId: target.clip.id,
        timelineStartUs: step.timelineStartUs,
      };
    case "duplicate":
      if (target === null) return null;
      return {
        type: "duplicate_clip",
        variantId,
        sourceTrackId: target.trackId,
        targetTrackId: target.trackId,
        clipId: target.clip.id,
        duplicateClipId: `history-step-${stepIndex}-duplicate`,
        timelineStartUs: step.timelineStartUs,
      };
    case "trim": {
      if (target === null) return null;
      const { clip } = target;
      const maximumReduction = Math.min(clip.timelineDurationUs, clip.sourceDurationUs) - 1;
      const startDeltaUs = Math.min(
        percentOf(clip.timelineDurationUs, step.startPercent),
        Math.floor(maximumReduction / 2),
      );
      const endDeltaUs = Math.min(
        percentOf(clip.timelineDurationUs, step.endPercent),
        maximumReduction - startDeltaUs,
      );
      return {
        type: "trim_clip",
        variantId,
        trackId: target.trackId,
        clipId: clip.id,
        timelineStartUs: clip.timelineStartUs + startDeltaUs,
        timelineDurationUs: clip.timelineDurationUs - startDeltaUs - endDeltaUs,
        sourceStartUs: clip.sourceStartUs + startDeltaUs,
        sourceDurationUs: clip.sourceDurationUs - startDeltaUs - endDeltaUs,
      };
    }
    case "split":
      if (target === null) return null;
      return {
        type: "split_clip",
        variantId,
        trackId: target.trackId,
        clipId: target.clip.id,
        splitAtUs:
          target.clip.timelineStartUs +
          Math.max(1, percentOf(target.clip.timelineDurationUs, step.atPercent)),
        rightClipId: `history-step-${stepIndex}-right`,
      };
    case "delete":
      // Keep at least one Clip so later steps keep meaningful targets.
      if (target === null || targets.length < 2) return null;
      return { type: "delete_clip", variantId, trackId: target.trackId, clipId: target.clip.id };
    case "remove_range": {
      if (variant.durationUs < 2) return null;
      const startUs = Math.min(
        percentOf(variant.durationUs, step.startPercent),
        variant.durationUs - 1,
      );
      const endUs = Math.min(
        variant.durationUs,
        startUs + Math.max(1, percentOf(variant.durationUs, step.lengthPercent)),
      );
      return { type: "remove_timeline_range", variantId, range: { startUs, endUs } };
    }
    case "set_aspect_ratio":
      return { type: "set_aspect_ratio", variantId, aspectRatio: step.aspectRatio };
    case "create_variant":
      return {
        type: "create_variant",
        sourceVariantId: variantId,
        variantId: `history-step-${stepIndex}-variant`,
        aspectRatio: step.aspectRatio,
        name: `Variant ${stepIndex}`,
      };
  }
}

/** Resolves a step to a schema-valid and domain-valid command, falling back to a no-risk edit. */
function validCommandForStep(
  snapshot: ProjectSnapshotV1,
  step: EditStep,
  stepIndex: number,
): EditCommandV1 {
  const candidate = commandForStep(snapshot, step, stepIndex);
  if (candidate !== null && validateEditCommand(snapshot, candidate).valid) return candidate;
  const variant = snapshot.variants[snapshot.activeVariantId]!;
  return {
    type: "set_aspect_ratio",
    variantId: variant.id,
    aspectRatio: variant.aspectRatio === "16:9" ? "9:16" : "16:9",
  };
}

describe("Design Property 2: Edit History Round Trip", () => {
  it(
    "adds one entry per command, undoes to the initial state, and redoes to the final state",
    () => {
      /** **Validates: Requirements 2.4, 2.5** */
      fc.assert(
        fc.property(scenarioArbitrary, ({ base, steps }) => {
          const initial: ProjectSnapshotV1 = structuredClone(base.project);
          let history: EditHistoryState = initializeEditHistory(initial);

          steps.forEach((step, stepIndex) => {
            const before = history.snapshot;
            const envelope: CommandEnvelopeV1 = CommandEnvelopeV1Schema.parse({
              id: `history-command-${stepIndex}`,
              idempotencyKey: `history-key-${stepIndex}`,
              expectedRevision: before.revision,
              actor: "creator",
              command: validCommandForStep(before, step, stepIndex),
            });

            const result = applyCommand(before, envelope, {
              appliedAt: APPLIED_AT,
              historyEntryId: `history-entry-${stepIndex}`,
            });
            expect(result.replayed).toBe(false);
            expect(result.snapshot.history.entries).toHaveLength(before.history.entries.length + 1);
            expect(result.snapshot.history.cursor).toBe(stepIndex + 1);

            history = appendHistoryEntry(history, result.snapshot, result.historyEntry);
            expect(history.snapshot.history.entries).toHaveLength(stepIndex + 1);
            expect(history.snapshot.history.entries.at(-1)?.envelope).toEqual(envelope);
            expect(history.checkpoints).toHaveLength(stepIndex + 2);
          });

          const final = history.snapshot;
          const commandCount = steps.length;

          for (let index = 0; index < commandCount; index += 1) {
            expect(canUndo(history)).toBe(true);
            history = undo(history);
          }
          expect(canUndo(history)).toBe(false);
          expect(history.snapshot.history.cursor).toBe(0);
          expect(history.snapshot.history.entries).toHaveLength(commandCount);
          expect(projectSnapshotsEqual(history.snapshot, initial)).toBe(true);

          for (let index = 0; index < commandCount; index += 1) {
            expect(canRedo(history)).toBe(true);
            history = redo(history);
          }
          expect(canRedo(history)).toBe(false);
          expect(history.snapshot.history.cursor).toBe(commandCount);
          expect(projectSnapshotsEqual(history.snapshot, final)).toBe(true);
          expect(history.snapshot.revision).toBe(final.revision + 2 * commandCount);
        }),
        { numRuns: 250 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
