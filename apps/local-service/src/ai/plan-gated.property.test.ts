import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { EditPlanItemV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { buildPlanningContext } from "@opencut/ai-orchestrator";
import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { ServiceError } from "../errors.js";
import {
  BASE_DURATION_US,
  createBaseProject,
  decide,
  makePlan,
  S,
  startPlanHarness,
  type PlanHarness,
} from "../testing/plan-fixtures.js";
import { AI_SERVICE_ERROR_CODES } from "./ai-plan-service.js";

/*
 * Design Property 6: AI Mutations Are Plan-Gated and Explainable (Requirements 4.1, 4.2).
 *
 * For every Creator request, the AI Editing Agent shall leave Project state unchanged
 * until a valid Edit Plan exists and an item is approved, and every proposed item shall
 * contain a reason and an affected Timeline range when the command is range-based.
 *
 * Generated provider answers: drafts mixing valid items with malformed, unsupported,
 * out-of-range, unexplained, and unknown-target items; "unsupported" answers; arbitrary
 * JSON; and provider errors. Requests are arbitrary text. For each, the Project must be
 * identical after the review step, after planning, and after any number of rejections;
 * it changes only when an item is approved, by exactly one Edit History entry.
 */

const PROPERTY_TIMEOUT_MS = 240_000;
const CAPTIONS = [
  { startUs: 10 * S, durationUs: S, text: "Halves" },
  { startUs: 20 * S, durationUs: S, text: "Quarters" },
  { startUs: 30 * S, durationUs: S, text: "Thirds" },
];
/** Aliases the base Project's captions have in the planning context. */
let captionAliases: string[] = [];

const text = fc.constantFrom("Halves", "Key idea", "Remember this", "Chapter two");
const explained = { summary: "Proposed change", reason: "It makes the lesson clearer." };
const span = (min: number, max: number) =>
  fc
    .tuple(fc.integer({ min, max: max - 1 }), fc.integer({ min: 10_000, max: 3 * S }))
    .map(([startUs, length]) => ({ startUs, endUs: Math.min(max, startUs + length) }));

/** Items the compiler must accept against the base Project. */
const validItem = fc.oneof(
  span(0, BASE_DURATION_US).map((range) => ({ op: "remove_range", ...range, ...explained })),
  fc
    .tuple(span(0, BASE_DURATION_US), text)
    .map(([range, value]) => ({ op: "add_title_card", ...range, text: value, ...explained })),
  fc
    .tuple(span(0, BASE_DURATION_US), text)
    .map(([range, value]) => ({ op: "add_emphasis", ...range, label: value, ...explained })),
  fc
    .tuple(fc.integer({ min: 0, max: BASE_DURATION_US - 1 }), text)
    .map(([atUs, title]) => ({ op: "add_chapter_marker", atUs, title, ...explained })),
  fc.tuple(fc.nat({ max: CAPTIONS.length - 1 }), text).map(([index, value]) => ({
    op: "update_caption",
    captionIndex: index,
    text: value,
    ...explained,
  })),
  fc.constant({ op: "style_captions", style: { fontSizePx: 64 }, ...explained }),
);

/** Items the compiler must leave out. */
const invalidItem = fc.oneof(
  fc.constant({ op: "teleport", ...explained }),
  span(0, BASE_DURATION_US).map((range) => ({
    op: "remove_range",
    ...range,
    summary: "No reason",
    reason: "",
  })),
  span(0, BASE_DURATION_US).map((range) => ({
    op: "remove_range",
    ...range,
    reason: "No summary",
  })),
  fc
    .integer({ min: BASE_DURATION_US, max: 2 * BASE_DURATION_US })
    .map((startUs) => ({ op: "remove_range", startUs, endUs: startUs + S, ...explained })),
  fc
    .integer({ min: 0, max: BASE_DURATION_US })
    .map((at) => ({ op: "add_title_card", startUs: at, endUs: at, text: "Empty", ...explained })),
  fc.constant({ op: "update_caption", clip: "track-9-clip-9", text: "Ghost", ...explained }),
  span(0, BASE_DURATION_US).map((range) => ({
    op: "remove_range",
    ...range,
    ...explained,
    script: "rm -rf /",
  })),
  fc.jsonValue(),
);

type Answer =
  | {
      readonly kind: "draft";
      readonly items: readonly { readonly valid: boolean; readonly item: unknown }[];
    }
  | { readonly kind: "unsupported"; readonly why: string }
  | { readonly kind: "garbage"; readonly value: unknown }
  | { readonly kind: "error" };

const answerArbitrary: fc.Arbitrary<Answer> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc
      .array(
        fc.oneof(
          { weight: 3, arbitrary: validItem.map((item) => ({ valid: true, item })) },
          { weight: 2, arbitrary: invalidItem.map((item) => ({ valid: false, item })) },
        ),
        { maxLength: 12 },
      )
      .map((items) => ({ kind: "draft" as const, items })),
  },
  {
    weight: 1,
    arbitrary: fc
      .string({ minLength: 1, maxLength: 80 })
      .filter((why) => why.trim().length > 0)
      .map((why) => ({ kind: "unsupported" as const, why })),
  },
  { weight: 1, arbitrary: fc.jsonValue().map((value) => ({ kind: "garbage" as const, value })) },
  { weight: 1, arbitrary: fc.constant({ kind: "error" as const }) },
);

const caseArbitrary = fc.record({
  request: fc.string({ minLength: 1, maxLength: 300 }),
  answer: answerArbitrary,
  /** Per item: reject it before the first approval? */
  rejectFirst: fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }),
});

function resolveAliases(item: unknown): unknown {
  if (typeof item !== "object" || item === null || !("captionIndex" in item)) return item;
  const { captionIndex, ...rest } = item as { captionIndex: number };
  return { ...rest, clip: captionAliases[captionIndex] ?? "missing" };
}

const RANGE_BASED = new Set([
  "remove_timeline_range",
  "add_clip",
  "update_caption",
  "set_caption_clips",
]);

function expectExplained(item: EditPlanItemV1, durationUs: number): void {
  expect(item.summary.trim().length).toBeGreaterThan(0);
  expect(item.reason.trim().length).toBeGreaterThan(0);
  expect(item.decision).toBe("pending");
  if (!RANGE_BASED.has(item.command.type)) return;
  const range = item.affectedRange;
  if (range === null) throw new Error(`Range-based item ${item.id} has no affected range`);
  expect(range.startUs).toBeGreaterThanOrEqual(0);
  expect(range.endUs).toBeGreaterThan(range.startUs);
  expect(range.endUs).toBeLessThanOrEqual(durationUs);
  // The shown range is the range the command changes.
  const { command } = item;
  if (command.type === "remove_timeline_range" || command.type === "update_caption")
    expect(command.range).toEqual(range);
  if (command.type === "add_clip") {
    expect({
      startUs: command.clip.timelineStartUs,
      endUs: command.clip.timelineStartUs + command.clip.timelineDurationUs,
    }).toEqual(range);
  }
  if (command.type === "set_caption_clips") {
    for (const clip of command.clips) {
      expect(clip.timelineStartUs).toBeGreaterThanOrEqual(range.startUs);
      expect(clip.timelineStartUs + clip.timelineDurationUs).toBeLessThanOrEqual(range.endUs);
    }
  }
}

let workspace: string;
let harness: PlanHarness;

beforeAll(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-property-6-")));
  harness = await startPlanHarness(join(workspace, "data"));
  const probe = await createBaseProject(harness, CAPTIONS);
  const aliases = buildPlanningContext(probe, []).aliases.clips;
  captionAliases = CAPTIONS.map(
    (_, index) =>
      [...aliases.entries()].find(([, real]) => real === `caption-${String(index)}`)?.[0] ??
      "missing",
  );
});

afterAll(async () => {
  await harness?.handle.close();
  await rm(workspace, { recursive: true, force: true });
});

describe("Design Property 6: AI Mutations Are Plan-Gated and Explainable", () => {
  it(
    "changes nothing until an item of a valid plan is approved, and explains every item",
    async () => {
      await fc.assert(
        fc.asyncProperty(caseArbitrary, async ({ request, answer, rejectFirst }) => {
          const snapshot = await createBaseProject(harness, CAPTIONS);
          const load = (): ProjectSnapshotV1 => harness.api.service.loadProject(snapshot.projectId);
          harness.answer =
            answer.kind === "draft"
              ? { items: answer.items.map((entry) => resolveAliases(entry.item)) }
              : answer.kind === "unsupported"
                ? { unsupported: answer.why, items: [] }
                : answer.kind === "garbage"
                  ? answer.value
                  : new Error("provider exploded: api_key=sk-SECRET");

          const requestsBefore = harness.provider.requests.length;
          const plan = await makePlan(harness, snapshot, request);
          // The provider was asked exactly once, and nothing changed.
          expect(harness.provider.requests.length).toBe(requestsBefore + 1);
          expect(load()).toEqual(snapshot);

          const validCount =
            answer.kind === "draft" ? answer.items.filter((entry) => entry.valid).length : 0;
          if (plan.status === "failed") {
            expect(validCount).toBe(0);
            expect(plan.items).toEqual([]);
            expect(plan.error?.message.trim().length ?? 0).toBeGreaterThan(0);
            expect(JSON.stringify(plan)).not.toContain("SECRET");
            // A failed plan cannot be decided, and still nothing changed.
            expect(() =>
              decide(harness, snapshot.projectId, plan.id, [
                { itemId: "any", decision: "approved" },
              ]),
            ).toThrow(ServiceError);
            try {
              decide(harness, snapshot.projectId, plan.id, [
                { itemId: "any", decision: "approved" },
              ]);
            } catch (error) {
              expect((error as ServiceError).code).toBe(AI_SERVICE_ERROR_CODES.planNotReady);
            }
            expect(load()).toEqual(snapshot);
            return;
          }

          // A valid plan: every usable item is in it, every other one is left out with a reason.
          expect(plan.status).toBe("ready");
          if (answer.kind !== "draft") throw new Error(`A ${answer.kind} answer produced a plan`);
          expect(plan.items).toHaveLength(validCount);
          expect(plan.omittedItems).toHaveLength(answer.items.length - validCount);
          expect(plan.omittedItems.every((item) => item.message.trim().length > 0)).toBe(true);
          const durationUs = snapshot.variants[snapshot.activeVariantId]?.durationUs ?? 0;
          for (const item of plan.items) expectExplained(item, durationUs);

          // Rejections change nothing.
          const rejected = plan.items.filter((_, index) => rejectFirst[index] === true);
          if (rejected.length > 0) {
            const response = decide(
              harness,
              snapshot.projectId,
              plan.id,
              rejected.map((item) => ({ itemId: item.id, decision: "rejected" })),
            );
            expect(response.results.every((result) => result.outcome === "rejected")).toBe(true);
            expect(load()).toEqual(snapshot);
          }

          // The first approval is the first change: exactly one AI history entry.
          const candidate = plan.items.find((_, index) => rejectFirst[index] !== true);
          if (candidate === undefined) return;
          const response = decide(harness, snapshot.projectId, plan.id, [
            { itemId: candidate.id, decision: "approved" },
          ]);
          expect(response.results).toEqual([
            { itemId: candidate.id, outcome: "applied", message: null },
          ]);
          const after = load();
          expect(after.revision).toBe(snapshot.revision + 1);
          expect(
            after.history.entries
              .slice(snapshot.history.entries.length)
              .map((entry) => [entry.envelope.actor, entry.envelope.id]),
          ).toEqual([["ai", `ai-${candidate.id}`]]);
        }),
        { numRuns: 100 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
