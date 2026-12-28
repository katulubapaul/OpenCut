import { describe, expect, it } from "vitest";
import * as fc from "fast-check";

import type {
  ClipV1,
  CommandEnvelopeV1,
  EditCommandV1,
  ProjectSnapshotV1,
  SourceAssetV1,
} from "@opencut/contracts";
import {
  deterministicFingerprint,
  editScenarioArbitrary,
  MEDIA_FIXTURES,
  type FixtureClipEditCommand,
} from "@opencut/test-fixtures";

import { applyCommand } from "./index.js";

/**
 * Extra Clip edits layered on the shared fixture scenario so that every Clip editing
 * command named by Requirements 2.1 and 2.2 (add, trim, split, move, duplicate, delete)
 * appears in generated sequences.
 */
type ExtraClipEdit =
  | { type: "split"; ratioPercent: number }
  | { type: "add"; timelineStartUs: number }
  | { type: "delete_derived" };

type ClipEditStep = FixtureClipEditCommand | ExtraClipEdit;

const extraClipEditArbitrary: fc.Arbitrary<ExtraClipEdit> = fc.oneof(
  fc.record({
    type: fc.constant("split" as const),
    ratioPercent: fc.integer({ min: 1, max: 99 }),
  }),
  fc.record({
    type: fc.constant("add" as const),
    timelineStartUs: fc.integer({ min: 0, max: 20_000_000 }),
  }),
  fc.record({ type: fc.constant("delete_derived" as const) }),
);

const propertyScenarioArbitrary = fc
  .record({
    scenario: editScenarioArbitrary,
    extras: fc.array(extraClipEditArbitrary, { maxLength: 8 }),
  })
  .map(({ scenario, extras }) => {
    const steps: ClipEditStep[] = [];
    const length = Math.max(scenario.commands.length, extras.length);
    for (let index = 0; index < length; index += 1) {
      const fixtureStep = scenario.commands[index];
      const extraStep = extras[index];
      if (fixtureStep !== undefined) steps.push(fixtureStep);
      if (extraStep !== undefined) steps.push(extraStep);
    }
    return { ...scenario, steps };
  });

/** Original media bytes keyed by fingerprint; these stand in for the files on disk. */
const sourceBytesByFingerprint = new Map(
  Object.values(MEDIA_FIXTURES).map((fixture) => [fixture.fingerprint, fixture.bytes] as const),
);
const pristineBytesByFingerprint = new Map(
  Object.values(MEDIA_FIXTURES).map(
    (fixture) => [fixture.fingerprint, fixture.bytes.slice()] as const,
  ),
);

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function immutableSourceFields(
  asset: SourceAssetV1,
): Pick<SourceAssetV1, "sourceUri" | "fingerprint" | "probe"> {
  return {
    sourceUri: asset.sourceUri,
    fingerprint: asset.fingerprint,
    probe: structuredClone(asset.probe),
  };
}

function sourceFieldsByAsset(snapshot: ProjectSnapshotV1) {
  return Object.fromEntries(
    Object.entries(snapshot.assets).map(([assetId, asset]) => [
      assetId,
      immutableSourceFields(asset),
    ]),
  );
}

function findClip(
  snapshot: ProjectSnapshotV1,
  variantId: string,
  trackId: string,
  clipId: string,
): ClipV1 | undefined {
  const track = snapshot.variants[variantId]?.tracks.find((candidate) => candidate.id === trackId);
  return track?.clips.find((candidate) => candidate.id === clipId);
}

interface StepContext {
  snapshot: ProjectSnapshotV1;
  variantId: string;
  trackId: string;
  clipId: string;
  assetId: string;
  /** Clip IDs created by add, duplicate, or split, most recent last. */
  derivedClipIds: string[];
}

/** Builds a valid command for the step, or `null` when the step has no valid target. */
function commandForStep(
  context: StepContext,
  step: ClipEditStep,
  stepIndex: number,
): EditCommandV1 | null {
  const { snapshot, variantId, trackId, clipId } = context;
  const clip = findClip(snapshot, variantId, trackId, clipId);
  if (clip === undefined) throw new Error(`Generated scenario lost target clip ${clipId}`);

  switch (step.type) {
    case "move":
      return {
        type: "move_clip",
        variantId,
        sourceTrackId: trackId,
        targetTrackId: trackId,
        clipId,
        timelineStartUs: step.timelineStartUs,
      };
    case "duplicate": {
      const duplicateClipId = `${clipId}-duplicate-${stepIndex}`;
      context.derivedClipIds.push(duplicateClipId);
      return {
        type: "duplicate_clip",
        variantId,
        sourceTrackId: trackId,
        targetTrackId: trackId,
        clipId,
        duplicateClipId,
        timelineStartUs: step.timelineStartUs,
      };
    }
    case "trim": {
      const maximumReduction = Math.min(clip.timelineDurationUs, clip.sourceDurationUs) - 1;
      const startDeltaUs = Math.min(step.startDeltaUs, Math.floor(maximumReduction / 2));
      const endDeltaUs = Math.min(step.endDeltaUs, maximumReduction - startDeltaUs);
      return {
        type: "trim_clip",
        variantId,
        trackId,
        clipId,
        timelineStartUs: clip.timelineStartUs + startDeltaUs,
        timelineDurationUs: clip.timelineDurationUs - startDeltaUs - endDeltaUs,
        sourceStartUs: clip.sourceStartUs + startDeltaUs,
        sourceDurationUs: clip.sourceDurationUs - startDeltaUs - endDeltaUs,
      };
    }
    case "split": {
      const offsetUs = Math.floor((clip.timelineDurationUs * step.ratioPercent) / 100);
      if (offsetUs <= 0 || offsetUs >= clip.timelineDurationUs) return null;
      const rightClipId = `${clipId}-split-${stepIndex}`;
      context.derivedClipIds.push(rightClipId);
      return {
        type: "split_clip",
        variantId,
        trackId,
        clipId,
        splitAtUs: clip.timelineStartUs + offsetUs,
        rightClipId,
      };
    }
    case "add": {
      const asset = snapshot.assets[context.assetId];
      if (asset === undefined) throw new Error(`Generated scenario lost asset ${context.assetId}`);
      const addedClipId = `${clipId}-added-${stepIndex}`;
      context.derivedClipIds.push(addedClipId);
      return {
        type: "add_clip",
        variantId,
        trackId,
        clip: {
          id: addedClipId,
          assetId: asset.id,
          timelineStartUs: step.timelineStartUs,
          timelineDurationUs: asset.probe.durationUs,
          sourceStartUs: 0,
          sourceDurationUs: asset.probe.durationUs,
          transform: null,
          gain: null,
          generatedContent: null,
        },
      };
    }
    case "delete_derived": {
      const derivedClipId = context.derivedClipIds.pop();
      if (derivedClipId === undefined) return null;
      return { type: "delete_clip", variantId, trackId, clipId: derivedClipId };
    }
    case "delete":
      // Deleting the scenario's target Clip would end the sequence; derived Clips are
      // deleted through `delete_derived` instead.
      return null;
  }
}

describe("Design Property 1: Source Assets Remain Immutable", () => {
  it("preserves source identity, probe data, bytes, and valid Clip references across Clip edits", () => {
    /** **Validates: Requirements 1.3, 2.1, 2.2** */
    fc.assert(
      fc.property(propertyScenarioArbitrary, (scenario) => {
        const initialProject: ProjectSnapshotV1 = scenario.project;
        const initialProjectCopy = structuredClone(initialProject);
        const initialSourceFields = sourceFieldsByAsset(initialProject);
        const initialAssetIds = Object.keys(initialProject.assets).sort();
        const assetId = initialAssetIds[0];
        if (assetId === undefined) throw new Error("Generated scenario has no Source Asset");

        const context: StepContext = {
          snapshot: initialProject,
          variantId: initialProject.activeVariantId,
          trackId: scenario.trackId,
          clipId: scenario.clipId,
          assetId,
          derivedClipIds: [],
        };

        scenario.steps.forEach((step, stepIndex) => {
          const command = commandForStep(context, step, stepIndex);
          if (command === null) return;
          const envelope: CommandEnvelopeV1 = {
            id: `property-command-${stepIndex}`,
            idempotencyKey: `property-key-${stepIndex}`,
            expectedRevision: context.snapshot.revision,
            actor: "creator",
            command,
          };
          context.snapshot = applyCommand(context.snapshot, envelope, {
            appliedAt: "2024-01-01T00:00:00.000Z",
          }).snapshot;
        });
        const finalProject = context.snapshot;

        // The input snapshot, including its assets, is not mutated in place.
        expect(initialProject).toEqual(initialProjectCopy);

        // Source URI, fingerprint, and probe data of every pre-existing asset are unchanged,
        // and no asset was added or removed by Clip edits.
        expect(Object.keys(finalProject.assets).sort()).toEqual(initialAssetIds);
        expect(sourceFieldsByAsset(finalProject)).toEqual(initialSourceFields);

        // Original media bytes are unchanged and still match each recorded fingerprint.
        for (const asset of Object.values(finalProject.assets)) {
          const currentBytes = sourceBytesByFingerprint.get(asset.fingerprint);
          const pristineBytes = pristineBytesByFingerprint.get(asset.fingerprint);
          if (currentBytes === undefined || pristineBytes === undefined) {
            throw new Error(`Asset ${asset.id} has no deterministic source-byte fixture`);
          }
          expect(bytesEqual(currentBytes, pristineBytes)).toBe(true);
          expect(deterministicFingerprint(currentBytes)).toBe(asset.fingerprint);
        }

        // Every asset-backed Clip references an existing Source Asset.
        for (const variant of Object.values(finalProject.variants)) {
          for (const track of variant.tracks) {
            for (const clip of track.clips) {
              if (clip.assetId !== null) expect(finalProject.assets[clip.assetId]).toBeDefined();
            }
          }
        }
      }),
      { numRuns: 250 },
    );
  });
});
