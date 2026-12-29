import type { EditCommandV1, ProjectSnapshotV1, TrackV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { headHandleUs, tailHandleUs, TRANSITION_KIND_IDS } from "@opencut/transitions";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { reduceEditCommand, validateEditCommand } from "./command-reducer.js";
import { validateProject } from "./domain-models.js";
import { transitionsOf } from "./overlay-invariants.js";

/*
 * Property: Transitions never move Clips, change the Timeline's length, need media the
 * Clips do not have, or outlive the Clips they join.
 *
 * For a random video Track (Clips that touch or leave gaps, of a 12 s video), with
 * Transitions on every Cut and fades at the first and last Clip, and then any sequence
 * of moves, trims, splits, deletions, and range removals:
 * - every Clip and the Timeline length are exactly what the same edits give without
 *   Transitions;
 * - each Transition's half-duration fits within the Handles of the Clips it joins;
 * - the Project stays valid: every Transition joins Clips on its Track that still meet.
 */

const ASSET_US = 12_000_000;

interface Plan {
  readonly clips: readonly { durationUs: number; gapUs: number; sourceStartUs: number }[];
  readonly kind: string;
  readonly durationUs: number;
}

function build(plan: Plan): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("property");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "video",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: ASSET_US },
  });
  builder.withTrack("video", { id: "v1", rippleEnabled: true });
  let at = 0;
  plan.clips.forEach((clip, index) => {
    at += clip.gapUs;
    builder.withClip("v1", "video", {
      id: `c${String(index)}`,
      timelineStartUs: at,
      timelineDurationUs: clip.durationUs,
      sourceStartUs: Math.min(clip.sourceStartUs, ASSET_US - clip.durationUs),
      sourceDurationUs: clip.durationUs,
    });
    at += clip.durationUs;
  });
  return builder.build();
}

function tryApply(snapshot: ProjectSnapshotV1, command: EditCommandV1): ProjectSnapshotV1 | null {
  return validateEditCommand(snapshot, command).valid ? reduceEditCommand(snapshot, command) : null;
}

function withTransitions(snapshot: ProjectSnapshotV1, plan: Plan): ProjectSnapshotV1 {
  const variantId = snapshot.activeVariantId;
  let current =
    tryApply(snapshot, {
      type: "apply_transition_to_track",
      variantId,
      trackId: "v1",
      idPrefix: "t",
      kind: plan.kind,
      durationUs: plan.durationUs,
      easing: "ease_in_out",
      audioCrossfade: true,
    }) ?? snapshot;
  const clips = trackOf(current).clips;
  const first = clips[0];
  const last = clips.at(-1);
  for (const [id, fromClipId, toClipId] of [
    ["in", null, first?.id ?? null],
    ["out", last?.id ?? null, null],
  ] as const) {
    current =
      tryApply(current, {
        type: "set_transition",
        variantId,
        trackId: "v1",
        transition: {
          id,
          kind: "fade_black",
          fromClipId,
          toClipId,
          durationUs: plan.durationUs,
          easing: "linear",
          audioCrossfade: true,
        },
      }) ?? current;
  }
  return current;
}

function trackOf(snapshot: ProjectSnapshotV1): TrackV1 {
  const track = snapshot.variants[snapshot.activeVariantId]?.tracks.find(
    (item) => item.id === "v1",
  );
  if (track === undefined) throw new Error("No track");
  return track;
}

type Edit =
  | { kind: "move"; clip: number; to: number }
  | { kind: "trim"; clip: number; keep: number }
  | { kind: "split"; clip: number; at: number }
  | { kind: "delete"; clip: number }
  | { kind: "remove"; from: number; length: number };

/** Turns a generated edit into a command for the current Track, or null when it does not apply. */
function commandFor(snapshot: ProjectSnapshotV1, edit: Edit, step: number): EditCommandV1 | null {
  const variantId = snapshot.activeVariantId;
  const clips = [...trackOf(snapshot).clips].sort((a, b) => a.timelineStartUs - b.timelineStartUs);
  const duration = snapshot.variants[variantId]?.durationUs ?? 0;
  if (edit.kind === "remove") {
    if (duration < 2) return null;
    const startUs = Math.floor(edit.from * (duration - 1));
    const endUs = Math.min(
      duration,
      startUs + 1 + Math.floor(edit.length * (duration - startUs - 1)),
    );
    return { type: "remove_timeline_range", variantId, range: { startUs, endUs } };
  }
  const clip = clips[edit.clip % Math.max(1, clips.length)];
  if (clip === undefined) return null;
  switch (edit.kind) {
    case "move":
      return {
        type: "move_clip",
        variantId,
        sourceTrackId: "v1",
        targetTrackId: "v1",
        clipId: clip.id,
        timelineStartUs: Math.floor(edit.to * 15_000_000),
      };
    case "trim": {
      const keep = Math.max(1, Math.floor(clip.timelineDurationUs * edit.keep));
      return {
        type: "trim_clip",
        variantId,
        trackId: "v1",
        clipId: clip.id,
        timelineStartUs: clip.timelineStartUs,
        timelineDurationUs: keep,
        sourceStartUs: clip.sourceStartUs,
        sourceDurationUs: keep,
      };
    }
    case "split":
      return {
        type: "split_clip",
        variantId,
        trackId: "v1",
        clipId: clip.id,
        splitAtUs:
          clip.timelineStartUs + Math.max(1, Math.floor(clip.timelineDurationUs * edit.at)),
        rightClipId: `s${String(step)}`,
      };
    case "delete":
      return { type: "delete_clip", variantId, trackId: "v1", clipId: clip.id };
  }
}

const plan: fc.Arbitrary<Plan> = fc.record({
  clips: fc.array(
    fc.record({
      durationUs: fc.integer({ min: 200_000, max: 3_000_000 }),
      gapUs: fc.oneof(
        { weight: 3, arbitrary: fc.constant(0) },
        { weight: 1, arbitrary: fc.integer({ min: 1, max: 1_000_000 }) },
      ),
      sourceStartUs: fc.integer({ min: 0, max: ASSET_US }),
    }),
    { minLength: 1, maxLength: 6 },
  ),
  kind: fc.constantFrom(...TRANSITION_KIND_IDS),
  durationUs: fc.integer({ min: 2, max: 3_000_000 }),
});

const fraction = fc.double({ min: 0, max: 1, noNaN: true });
const edit: fc.Arbitrary<Edit> = fc.oneof(
  fc.record({ kind: fc.constant("move" as const), clip: fc.nat(), to: fraction }),
  fc.record({ kind: fc.constant("trim" as const), clip: fc.nat(), keep: fraction }),
  fc.record({ kind: fc.constant("split" as const), clip: fc.nat(), at: fraction }),
  fc.record({ kind: fc.constant("delete" as const), clip: fc.nat() }),
  fc.record({ kind: fc.constant("remove" as const), from: fraction, length: fraction }),
);

describe("Property: Transitions never move Clips, change the Timeline, need missing media, or outlive their Clips", () => {
  it("holds through any sequence of edits", () => {
    fc.assert(
      fc.property(plan, fc.array(edit, { maxLength: 8 }), (layout, edits) => {
        let plain = build(layout);
        let joined = withTransitions(plain, layout);
        edits.forEach((generated, step) => {
          const command = commandFor(plain, generated, step);
          if (command === null || !validateEditCommand(plain, command).valid) return;
          // The same edit is valid with Transitions: they never block an edit.
          expect(validateEditCommand(joined, command).valid).toBe(true);
          plain = reduceEditCommand(plain, command);
          joined = reduceEditCommand(joined, command);
        });

        const sorted = (snapshot: ProjectSnapshotV1) =>
          [...trackOf(snapshot).clips].sort((a, b) => a.id.localeCompare(b.id));
        expect(sorted(joined)).toEqual(sorted(plain));
        expect(joined.variants[joined.activeVariantId]?.durationUs).toBe(
          plain.variants[plain.activeVariantId]?.durationUs,
        );

        const track = trackOf(joined);
        const asset = joined.assets["video"];
        for (const transition of transitionsOf(track)) {
          const from = track.clips.find((clip) => clip.id === transition.fromClipId);
          const to = track.clips.find((clip) => clip.id === transition.toClipId);
          if (transition.fromClipId !== null) expect(from).toBeDefined();
          if (transition.toClipId !== null) expect(to).toBeDefined();
          if (from !== undefined && to !== undefined) {
            expect(transition.durationUs / 2).toBeLessThanOrEqual(tailHandleUs(from, asset));
            expect(transition.durationUs / 2).toBeLessThanOrEqual(headHandleUs(to, asset));
            expect(from.timelineStartUs + from.timelineDurationUs).toBe(to.timelineStartUs);
          }
        }
        const valid = validateProject(joined);
        expect(valid.success ? [] : valid.issues.map((issue) => issue.message)).toEqual([]);
      }),
      { numRuns: 300 },
    );
  });
});
