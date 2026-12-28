import {
  CONTRACT_SCHEMA_VERSION,
  type ClipV1,
  type EditPlanV1,
  type ProjectSnapshotV1,
} from "@opencut/contracts";
import { FakePlanningProvider } from "@opencut/ai-orchestrator";
import { FakeClock } from "@opencut/test-fixtures/clock";

import { startProjectService, type ProjectApi } from "../projects/project-api.js";
import type { LocalServiceHandle, LocalServiceLogger } from "../server.js";

/*
 * Shared setup for the Edit Plan property tests. One local service runs per test file;
 * every generated case gets its own Project. Service methods are called directly (no
 * HTTP) so hundreds of cases stay fast, while every edit still goes through SQLite, the
 * plan service, and the normal command pipeline.
 *
 * Base Timeline (60 s):
 * - Graphics 1: a backbone text Clip spanning 0-60 s, so removals ripple a real Clip and
 *   the Timeline duration is exactly 60 s minus what is removed.
 * - Captions 1: the generated captions.
 */

export const S = 1_000_000;
export const BASE_DURATION_US = 60 * S;
export const CAPTION_STYLE = {
  fontFamily: "sans-serif",
  fontSizePx: 40,
  color: "#ffffff",
  backgroundColor: null,
  align: "center",
} as const;

export interface PlanHarness {
  readonly handle: LocalServiceHandle;
  readonly api: ProjectApi;
  readonly provider: FakePlanningProvider;
  /** The answer the provider gives to the next plan request. */
  answer: unknown;
  key(prefix: string): string;
}

export async function startPlanHarness(
  dataRoot: string,
  extra: {
    readonly mcp?: NonNullable<Parameters<typeof startProjectService>[1]>["mcp"];
    readonly logger?: LocalServiceLogger;
  } = {},
): Promise<PlanHarness> {
  let keyCounter = 0;
  const harness: { answer: unknown } = { answer: { items: [] } };
  const provider = new FakePlanningProvider({ respond: () => harness.answer });
  const { handle, api } = await startProjectService(
    { dataRoot, ...(extra.logger === undefined ? {} : { logger: extra.logger }) },
    {
      autosave: { timers: new FakeClock(Date.now()) },
      ai: { providers: [provider] },
      ...(extra.mcp === undefined ? {} : { mcp: extra.mcp }),
    },
  );
  return Object.assign(harness, {
    handle,
    api,
    provider,
    key: (prefix: string) => {
      keyCounter += 1;
      return `${prefix}-${String(keyCounter)}`;
    },
  });
}

export interface CaptionSpec {
  readonly startUs: number;
  readonly durationUs: number;
  readonly text: string;
}

function generated(
  id: string,
  startUs: number,
  durationUs: number,
  content: NonNullable<ClipV1["generatedContent"]>,
): ClipV1 {
  return {
    id,
    assetId: null,
    timelineStartUs: startUs,
    timelineDurationUs: durationUs,
    sourceStartUs: 0,
    sourceDurationUs: durationUs,
    transform: null,
    gain: null,
    generatedContent: content,
  };
}

/** A new Project with the base Timeline and these captions (ids `caption-<index>`). */
export async function createBaseProject(
  harness: PlanHarness,
  captions: readonly CaptionSpec[],
): Promise<ProjectSnapshotV1> {
  const { api } = harness;
  let snapshot = (
    await api.service.createProject(
      {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        name: "Property lesson",
        autosaveInactivityMs: 600_000,
      },
      harness.key("create"),
    )
  ).body.snapshot;
  const apply = (
    command: Parameters<ProjectApi["service"]["applyCommand"]>[1]["envelope"]["command"],
  ) => {
    const key = harness.key("setup");
    snapshot = api.service.applyCommand(
      snapshot.projectId,
      {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        envelope: {
          id: key,
          idempotencyKey: key,
          expectedRevision: snapshot.revision,
          actor: "creator",
          command,
        },
      },
      key,
    ).body.snapshot;
  };
  const variantId = snapshot.activeVariantId;
  apply({
    type: "add_clip",
    variantId,
    trackId: "track-graphic-1",
    clip: generated("backbone", 0, BASE_DURATION_US, {
      type: "text",
      text: "Backbone",
      style: CAPTION_STYLE,
    }),
  });
  if (captions.length > 0) {
    apply({
      type: "set_caption_clips",
      variantId,
      trackId: "track-caption-1",
      clips: captions.map((caption, index) =>
        generated(`caption-${String(index)}`, caption.startUs, caption.durationUs, {
          type: "caption",
          text: caption.text,
          style: CAPTION_STYLE,
        }),
      ),
    });
  }
  return snapshot;
}

/** Discloses, asks for a plan with `harness.answer`, and waits for it to finish. */
export async function makePlan(
  harness: PlanHarness,
  snapshot: ProjectSnapshotV1,
  request: string,
): Promise<EditPlanV1> {
  const { api } = harness;
  const disclosure = api.aiPlans.createDisclosure(snapshot.projectId, {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    providerId: harness.provider.info.id,
    selectedRanges: [],
    idempotencyKey: harness.key("disclose"),
  }).body.disclosure;
  const created = api.aiPlans.createPlan(snapshot.projectId, {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    request,
    expectedRevision: snapshot.revision,
    selectedRanges: [],
    disclosureRecordId: disclosure.id,
    idempotencyKey: harness.key("plan"),
  }).body.plan;
  await api.aiPlans.whenIdle();
  return api.aiPlans.get(snapshot.projectId, created.id);
}

export function decide(
  harness: PlanHarness,
  projectId: string,
  planId: string,
  decisions: { itemId: string; decision: "approved" | "rejected" }[],
) {
  const { api } = harness;
  return api.aiPlans.decide(projectId, planId, {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    decisions,
    expectedRevision: api.service.loadProject(projectId).revision,
    idempotencyKey: harness.key("decide"),
  });
}

export function trackClips(snapshot: ProjectSnapshotV1, trackId: string): ClipV1[] {
  return (
    snapshot.variants[snapshot.activeVariantId]?.tracks.find((track) => track.id === trackId)
      ?.clips ?? []
  );
}
