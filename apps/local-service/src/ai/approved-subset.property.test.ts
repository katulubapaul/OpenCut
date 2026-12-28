import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { EditPlanItemV1 } from "@opencut/contracts";
import { buildPlanningContext } from "@opencut/ai-orchestrator";
import * as fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  BASE_DURATION_US,
  CAPTION_STYLE,
  createBaseProject,
  decide,
  makePlan,
  S,
  startPlanHarness,
  trackClips,
  type CaptionSpec,
  type PlanHarness,
} from "../testing/plan-fixtures.js";

/*
 * Design Property 5: AI Decisions Apply Exactly the Approved Subset
 * (Requirements 4.3, 4.4, 4.5, 4.6).
 *
 * For every valid Edit Plan and every subset of its items selected for approval,
 * applying the decisions shall execute every approved item once, execute no rejected
 * item, preserve state affected only by rejected items, and append one Edit History
 * entry per applied item.
 *
 * Generated plans mix removals in 0-10 s with title cards, emphasis labels, and chapter
 * markers in 10-50 s, caption text edits on distinct captions in 10-40 s, and sometimes a
 * caption restyle. Decisions are split into up to three requests in random order, and
 * approved items are sometimes approved again. Removals all lie before every other item,
 * so an independent oracle knows where everything must end up: approved additions and
 * captions move earlier by exactly the total approved removal time R, whatever order the
 * requests came in, and the Timeline ends at 60 s - R.
 */

const PROPERTY_TIMEOUT_MS = 240_000;
const explained = { summary: "Proposed change", reason: "It makes the lesson clearer." };

interface Scenario {
  readonly captions: readonly CaptionSpec[];
  readonly removals: readonly { readonly startUs: number; readonly endUs: number }[];
  readonly additions: readonly (
    | {
        readonly op: "add_title_card";
        readonly startUs: number;
        readonly endUs: number;
        readonly text: string;
      }
    | {
        readonly op: "add_emphasis";
        readonly startUs: number;
        readonly endUs: number;
        readonly label: string;
      }
    | { readonly op: "add_chapter_marker"; readonly atUs: number; readonly title: string }
  )[];
  /** Indexes of captions whose text the plan changes, with the new text. */
  readonly captionEdits: readonly { readonly caption: number; readonly text: string }[];
  readonly restyle: { readonly fontSizePx: number; readonly color: string } | null;
  /** Per item: approve?, which request (0-2), order inside it, and whether to approve it again. */
  readonly decisions: readonly {
    readonly approve: boolean;
    readonly batch: number;
    readonly order: number;
    readonly repeat: boolean;
  }[];
}

const wordArbitrary = fc.constantFrom(
  "Halves",
  "Quarters",
  "Fractions",
  "Key idea",
  "Remember",
  "Equal parts",
  "Numerator",
);

/** Non-overlapping ranges inside [fromUs, toUs), each at least `minUs` long. */
function rangesIn(fromUs: number, toUs: number, max: number, minUs: number) {
  return fc
    .uniqueArray(fc.integer({ min: fromUs, max: toUs }), { minLength: 0, maxLength: max * 2 })
    .map((points) => {
      const sorted = [...points].sort((a, b) => a - b);
      const ranges: { startUs: number; endUs: number }[] = [];
      for (let index = 0; index + 1 < sorted.length; index += 2) {
        const startUs = sorted[index] ?? 0;
        const endUs = sorted[index + 1] ?? 0;
        if (endUs - startUs >= minUs) ranges.push({ startUs, endUs });
      }
      return ranges;
    });
}

const scenarioArbitrary: fc.Arbitrary<Scenario> = fc
  .record({
    captions: rangesIn(10 * S, 40 * S, 5, 200_000).chain((ranges) =>
      fc.tuple(...ranges.map(() => wordArbitrary)).map((texts) =>
        ranges.map((range, index) => ({
          startUs: range.startUs,
          durationUs: range.endUs - range.startUs,
          text: texts[index] ?? "Caption",
        })),
      ),
    ),
    removals: rangesIn(0, 10 * S, 4, 10_000),
    additions: fc.array(
      fc.oneof(
        fc
          .tuple(
            fc.integer({ min: 10 * S, max: 49 * S }),
            fc.integer({ min: 100_000, max: S }),
            wordArbitrary,
          )
          .map(([startUs, length, text]) => ({
            op: "add_title_card" as const,
            startUs,
            endUs: startUs + length,
            text,
          })),
        fc
          .tuple(
            fc.integer({ min: 10 * S, max: 49 * S }),
            fc.integer({ min: 100_000, max: S }),
            wordArbitrary,
          )
          .map(([startUs, length, label]) => ({
            op: "add_emphasis" as const,
            startUs,
            endUs: startUs + length,
            label,
          })),
        fc
          .tuple(fc.integer({ min: 10 * S, max: 49 * S }), wordArbitrary)
          .map(([atUs, title]) => ({ op: "add_chapter_marker" as const, atUs, title })),
      ),
      { maxLength: 4 },
    ),
    restyleWanted: fc.boolean(),
    restyle: fc.record({
      fontSizePx: fc.integer({ min: 20, max: 90 }),
      color: fc.constantFrom("#ffd500", "#00ff88", "#ff4444"),
    }),
    editPicks: fc.uniqueArray(fc.nat({ max: 4 }), { maxLength: 5 }),
    editTexts: fc.array(wordArbitrary, { minLength: 5, maxLength: 5 }),
    decisions: fc.array(
      fc.record({
        approve: fc.boolean(),
        batch: fc.nat({ max: 2 }),
        order: fc.nat({ max: 100 }),
        repeat: fc.boolean(),
      }),
      { minLength: 20, maxLength: 20 },
    ),
  })
  .map((raw) => ({
    captions: raw.captions,
    removals: raw.removals,
    additions: raw.additions,
    captionEdits: raw.editPicks
      .filter((pick) => pick < raw.captions.length)
      .map((caption, index) => ({ caption, text: `${raw.editTexts[index] ?? "Edited"} (edited)` })),
    restyle: raw.restyleWanted && raw.captions.length > 0 ? raw.restyle : null,
    decisions: raw.decisions,
  }))
  .filter(
    (scenario) =>
      scenario.removals.length +
        scenario.additions.length +
        scenario.captionEdits.length +
        (scenario.restyle === null ? 0 : 1) >
      0,
  );

let workspace: string;
let harness: PlanHarness;

beforeAll(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-property-5-")));
  harness = await startPlanHarness(join(workspace, "data"));
});

afterAll(async () => {
  await harness?.handle.close();
  await rm(workspace, { recursive: true, force: true });
});

type ItemKind = "removal" | "addition" | "captionEdit" | "restyle";

describe("Design Property 5: AI Decisions Apply Exactly the Approved Subset", () => {
  it(
    "applies every approved item once, no rejected item, and one history entry per applied item",
    async () => {
      await fc.assert(
        fc.asyncProperty(scenarioArbitrary, async (scenario) => {
          const snapshot = await createBaseProject(harness, scenario.captions);
          const aliases = buildPlanningContext(snapshot, []).aliases.clips;
          const aliasOf = (clipId: string) =>
            [...aliases.entries()].find(([, real]) => real === clipId)?.[0] ?? "";

          // The draft, and what kind of item each position is.
          const kinds: { kind: ItemKind; index: number }[] = [];
          const draftItems: unknown[] = [];
          scenario.removals.forEach((range, index) => {
            kinds.push({ kind: "removal", index });
            draftItems.push({ op: "remove_range", ...range, ...explained });
          });
          scenario.additions.forEach((addition, index) => {
            kinds.push({ kind: "addition", index });
            draftItems.push({ ...addition, ...explained });
          });
          scenario.captionEdits.forEach((edit, index) => {
            kinds.push({ kind: "captionEdit", index });
            draftItems.push({
              op: "update_caption",
              clip: aliasOf(`caption-${String(edit.caption)}`),
              text: edit.text,
              ...explained,
            });
          });
          if (scenario.restyle !== null) {
            kinds.push({ kind: "restyle", index: 0 });
            draftItems.push({ op: "style_captions", style: scenario.restyle, ...explained });
          }
          harness.answer = { items: draftItems };

          const plan = await makePlan(harness, snapshot, "Make the lesson clearer");
          expect(plan.status).toBe("ready");
          expect(plan.omittedItems).toEqual([]);
          expect(plan.items).toHaveLength(draftItems.length);

          // Split the decisions into requests.
          const decisions = plan.items.map((item, index) => ({
            item,
            ...(scenario.decisions[index] ?? { approve: false, batch: 0, order: 0, repeat: false }),
          }));
          const approved = new Set(
            decisions.filter((entry) => entry.approve).map((entry) => entry.item.id),
          );
          const historyBefore = snapshot.history.entries.length;
          for (let batch = 0; batch <= 2; batch += 1) {
            const requested = decisions
              .filter((entry) => entry.batch === batch)
              .sort((a, b) => a.order - b.order || a.item.id.localeCompare(b.item.id))
              .map((entry) => ({
                itemId: entry.item.id,
                decision: entry.approve ? ("approved" as const) : ("rejected" as const),
              }));
            if (requested.length === 0) continue;
            const response = decide(harness, snapshot.projectId, plan.id, requested);
            for (const result of response.results) {
              expect([result.itemId, result.outcome]).toEqual([
                result.itemId,
                approved.has(result.itemId) ? "applied" : "rejected",
              ]);
            }
          }
          const afterDecisions = harness.api.service.loadProject(snapshot.projectId);
          // Approving again is a replay: no second edit.
          const repeats = decisions
            .filter((entry) => entry.approve && entry.repeat)
            .map((entry) => ({ itemId: entry.item.id, decision: "approved" as const }));
          if (repeats.length > 0) {
            const replay = decide(harness, snapshot.projectId, plan.id, repeats);
            expect(replay.results.every((result) => result.outcome === "applied")).toBe(true);
          }
          const after = harness.api.service.loadProject(snapshot.projectId);
          expect(after).toEqual(afterDecisions);

          // One Edit History entry per approved item, made by the AI, none for rejected ones.
          const added = after.history.entries.slice(historyBefore);
          expect(added.map((entry) => entry.envelope.id).sort()).toEqual(
            [...approved].map((id) => `ai-${id}`).sort(),
          );
          expect(added.every((entry) => entry.envelope.actor === "ai")).toBe(true);
          expect(after.history.cursor).toBe(snapshot.history.cursor + approved.size);

          const final = harness.api.aiPlans.get(snapshot.projectId, plan.id);
          expect(final.items.map((item) => item.decision)).toEqual(
            plan.items.map((item) => (approved.has(item.id) ? "applied" : "rejected")),
          );
          expect(final.status).toBe(approved.size > 0 ? "applied" : "cancelled");

          // Oracle: where everything must be.
          const itemAt = (position: number): EditPlanItemV1 =>
            plan.items[position] as EditPlanItemV1;
          const removedUs = kinds.reduce((total, entry, position) => {
            if (entry.kind !== "removal" || !approved.has(itemAt(position).id)) return total;
            const range = scenario.removals[entry.index];
            return total + (range === undefined ? 0 : range.endUs - range.startUs);
          }, 0);
          expect(after.variants[after.activeVariantId]?.durationUs).toBe(
            BASE_DURATION_US - removedUs,
          );

          const graphics = new Map(
            trackClips(after, "track-graphic-1").map((clip) => [clip.id, clip]),
          );
          kinds.forEach((entry, position) => {
            const item = itemAt(position);
            if (entry.kind !== "addition" || item.command.type !== "add_clip") return;
            const clip = graphics.get(item.command.clip.id);
            if (!approved.has(item.id)) {
              expect(clip).toBeUndefined();
              return;
            }
            const planned = item.affectedRange;
            expect(clip).toMatchObject({
              timelineStartUs: (planned?.startUs ?? 0) - removedUs,
              timelineDurationUs: (planned?.endUs ?? 0) - (planned?.startUs ?? 0),
              generatedContent: item.command.clip.generatedContent,
            });
          });

          const restyleApproved = kinds.some(
            (entry, position) => entry.kind === "restyle" && approved.has(itemAt(position).id),
          );
          const captions = new Map(
            trackClips(after, "track-caption-1").map((clip) => [clip.id, clip]),
          );
          expect(captions.size).toBe(scenario.captions.length);
          scenario.captions.forEach((caption, index) => {
            const editPosition = kinds.findIndex(
              (entry) =>
                entry.kind === "captionEdit" &&
                scenario.captionEdits[entry.index]?.caption === index,
            );
            const edit =
              editPosition < 0
                ? undefined
                : scenario.captionEdits[kinds[editPosition]?.index ?? -1];
            const textApproved = editPosition >= 0 && approved.has(itemAt(editPosition).id);
            expect(captions.get(`caption-${String(index)}`)).toMatchObject({
              timelineStartUs: caption.startUs - removedUs,
              timelineDurationUs: caption.durationUs,
              generatedContent: {
                type: "caption",
                // Rejected and untouched captions keep their text.
                text: textApproved ? edit?.text : caption.text,
                style: restyleApproved ? { ...CAPTION_STYLE, ...scenario.restyle } : CAPTION_STYLE,
              },
            });
          });
          // Assets and transcripts are never touched by decisions.
          expect(after.assets).toEqual(snapshot.assets);
          expect(after.transcripts).toEqual(snapshot.transcripts);
        }),
        { numRuns: 250 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
