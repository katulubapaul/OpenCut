/*
 * AI Edit Plans through the local service (Requirements 4.1, 4.2, 4.7, 10.1, 10.2):
 * disclosure of exactly what is sent, first-transfer notice, single-use disclosures,
 * the project unchanged by planning, unsupported requests, and provider failures.
 */
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  AiDisclosureResponseV1Schema,
  AiProvidersResponseV1Schema,
  CONTRACT_SCHEMA_VERSION,
  EditPlanDecisionResponseV1Schema,
  EditPlanListResponseV1Schema,
  EditPlanResponseV1Schema,
  type EditPlanV1,
  type ProjectSnapshotV1,
} from "@opencut/contracts";
import {
  AI_PLAN_ERROR_CODES,
  FakePlanningProvider,
  type AiPlanningProvider,
} from "@opencut/ai-orchestrator";
import { FakeClock } from "@opencut/test-fixtures/clock";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ProjectSnapshotResponseSchema } from "../../../editor-web/src/api/responses.js";
import { startProjectService, type ProjectApi } from "../projects/project-api.js";
import type { LocalServiceHandle } from "../server.js";
import { AI_SERVICE_ERROR_CODES } from "./ai-plan-service.js";

let workspace: string;
const running: { handle: LocalServiceHandle; api: ProjectApi }[] = [];
let keys = 0;

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-ai-plan-")));
  await mkdir(join(workspace, "data"), { recursive: true });
});

afterEach(async () => {
  await Promise.all(running.splice(0).map(({ handle }) => handle.close()));
  await rm(workspace, { recursive: true, force: true });
});

async function launch(providers: readonly AiPlanningProvider[], timeoutMs?: number) {
  const started = await startProjectService(
    { dataRoot: join(workspace, "data") },
    {
      autosave: { timers: new FakeClock(Date.now()) },
      ai: { providers, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
    },
  );
  running.push(started);
  return started;
}

type Service = Awaited<ReturnType<typeof launch>>;

async function call(
  service: Service,
  method: "GET" | "POST",
  path: string,
  body?: Record<string, unknown>,
  keyInBody = true,
) {
  keys += 1;
  const envelopeKey = (body?.["envelope"] as { idempotencyKey?: string } | undefined)
    ?.idempotencyKey;
  const key =
    (body?.["idempotencyKey"] as string | undefined) ?? envelopeKey ?? `key-${String(keys)}`;
  const response = await fetch(`${service.handle.origin}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${service.handle.sessionToken}`,
      "Content-Type": "application/json",
      ...(method === "POST" ? { "Idempotency-Key": key } : {}),
    },
    ...(body === undefined
      ? {}
      : {
          body: JSON.stringify({
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            ...(keyInBody ? { idempotencyKey: key } : {}),
            ...body,
          }),
        }),
  });
  return {
    status: response.status,
    json: (await response.json()) as { error?: { code: string; message: string } } & Record<
      string,
      unknown
    >,
  };
}

/** A project named "Private Course" with a caption at 1-2 s and a chapter track. */
async function project(service: Service): Promise<ProjectSnapshotV1> {
  const created = await call(
    service,
    "POST",
    "/api/projects",
    { name: "Private Course", autosaveInactivityMs: 600_000 },
    false,
  );
  let snapshot = ProjectSnapshotResponseSchema.parse(created.json).snapshot;
  const add = await call(
    service,
    "POST",
    `/api/projects/${snapshot.projectId}/commands`,
    {
      envelope: {
        id: "add-caption",
        idempotencyKey: `add-caption-${snapshot.projectId}`,
        expectedRevision: snapshot.revision,
        actor: "creator",
        command: {
          type: "add_clip",
          variantId: snapshot.activeVariantId,
          trackId: "track-caption-1",
          clip: {
            id: "caption-1",
            assetId: null,
            timelineStartUs: 1_000_000,
            timelineDurationUs: 1_000_000,
            sourceStartUs: 0,
            sourceDurationUs: 1_000_000,
            transform: null,
            gain: null,
            generatedContent: {
              type: "caption",
              text: "Halves",
              style: {
                fontFamily: "sans-serif",
                fontSizePx: 40,
                color: "#ffffff",
                backgroundColor: null,
                align: "center",
              },
            },
          },
        },
      },
    },
    false,
  );
  expect(add.status).toBe(200);
  snapshot = ProjectSnapshotResponseSchema.parse(add.json).snapshot;
  return snapshot;
}

async function disclose(
  service: Service,
  snapshot: ProjectSnapshotV1,
  providerId: string,
  selectedRanges: { startUs: number; endUs: number }[] = [],
) {
  const response = await call(
    service,
    "POST",
    `/api/projects/${snapshot.projectId}/ai/disclosures`,
    { providerId, selectedRanges },
  );
  return AiDisclosureResponseV1Schema.parse(response.json);
}

async function plan(
  service: Service,
  snapshot: ProjectSnapshotV1,
  disclosureRecordId: string,
  request = "Make the lesson clearer",
  selectedRanges: { startUs: number; endUs: number }[] = [],
) {
  return call(service, "POST", `/api/projects/${snapshot.projectId}/ai/plans`, {
    request,
    expectedRevision: snapshot.revision,
    selectedRanges,
    disclosureRecordId,
  });
}

async function finished(service: Service, projectId: string, planId: string): Promise<EditPlanV1> {
  await service.api.aiPlans.whenIdle();
  return EditPlanResponseV1Schema.parse(
    (await call(service, "GET", `/api/projects/${projectId}/ai/plans/${planId}`)).json,
  ).plan;
}

async function load(service: Service, projectId: string): Promise<ProjectSnapshotV1> {
  return ProjectSnapshotResponseSchema.parse(
    (await call(service, "GET", `/api/projects/${projectId}`)).json,
  ).snapshot;
}

describe("AI Edit Plans", () => {
  it("sends exactly the reviewed context and makes a plan without changing the project", async () => {
    const provider = new FakePlanningProvider({
      respond: () => ({
        items: [
          {
            op: "update_caption",
            clip: "track-3-clip-1",
            text: "Halves of a whole",
            summary: "Clarify the caption",
            reason: "Names the whole.",
          },
          {
            op: "add_title_card",
            startUs: 0,
            endUs: 1_000_000,
            text: "Fractions",
            summary: "Add a title",
            reason: "Introduces the topic.",
          },
          { op: "teleport", summary: "x", reason: "y" },
        ],
        suggestions: [
          {
            kind: "b_roll",
            range: { startUs: 0, endUs: 1_000_000 },
            query: "fraction pizza",
            reason: "Shows the idea.",
          },
          {
            kind: "b_roll",
            range: { startUs: 0, endUs: 90_000_000 },
            query: "past the end",
            reason: "Too long.",
          },
          { kind: "buy_stock", query: "x" },
        ],
      }),
    });
    const service = await launch([provider]);
    const snapshot = await project(service);
    expect(
      AiProvidersResponseV1Schema.parse(
        (await call(service, "GET", "/api/ai/providers")).json,
      ).providers.map((item) => item.id),
    ).toEqual(["fake-planner"]);

    const { disclosure, firstTransfer } = await disclose(service, snapshot, "fake-planner");
    expect(firstTransfer).toBe(false);
    expect(disclosure).toMatchObject({
      destination: "This computer (test planner)",
      contentCategories: ["project_structure", "transcript"],
      selectedRanges: [],
    });
    expect(disclosure.contextPreview).not.toContain("Private Course");
    expect(disclosure.contextPreview).not.toContain(snapshot.projectId);
    expect(provider.requests).toEqual([]);

    const created = await plan(service, snapshot, disclosure.id);
    expect(created.status).toBe(202);
    const draft = EditPlanResponseV1Schema.parse(created.json).plan;
    expect(draft).toMatchObject({ status: "draft", baseRevision: snapshot.revision, items: [] });
    const ready = await finished(service, snapshot.projectId, draft.id);

    // The provider received exactly what was disclosed, plus the request and operations.
    expect(provider.requests).toHaveLength(1);
    expect(JSON.stringify(provider.requests[0]?.context)).toBe(disclosure.contextPreview);
    expect(provider.requests[0]?.instruction).toBe("Make the lesson clearer");
    expect(Object.keys(provider.requests[0]?.operations ?? {}).sort()).toEqual([
      "add_chapter_marker",
      "add_emphasis",
      "add_title_card",
      "remove_range",
      "style_captions",
      "update_caption",
    ]);

    expect(ready.status).toBe("ready");
    expect(
      ready.items.map((item) => [
        item.summary,
        item.reason,
        item.affectedRange,
        item.decision,
        item.preconditionRevision,
      ]),
    ).toEqual([
      [
        "Clarify the caption",
        "Names the whole.",
        { startUs: 1_000_000, endUs: 2_000_000 },
        "pending",
        snapshot.revision,
      ],
      [
        "Add a title",
        "Introduces the topic.",
        { startUs: 0, endUs: 1_000_000 },
        "pending",
        snapshot.revision,
      ],
    ]);
    expect(ready.items[0]?.command).toMatchObject({
      type: "update_caption",
      clipId: "caption-1",
      text: "Halves of a whole",
    });
    expect(ready.omittedItems).toEqual([
      {
        index: 2,
        code: "AI_ITEM_INVALID",
        message: "This proposed change is not one OpenCut supports, or it has no reason.",
      },
    ]);
    // Suggestions are advisory; only usable ones are kept.
    expect(ready.suggestions).toEqual([
      {
        kind: "b_roll",
        range: { startUs: 0, endUs: 1_000_000 },
        query: "fraction pizza",
        reason: "Shows the idea.",
      },
    ]);
    expect(ready.providerMetadata).toEqual({
      provider: "fake-planner",
      model: "fake-1",
      requestId: "fake-0",
      details: {},
    });

    // Planning never changed the project.
    const after = await load(service, snapshot.projectId);
    expect(after.revision).toBe(snapshot.revision);
    expect(after.variants).toEqual(snapshot.variants);
    expect(after.history).toEqual(snapshot.history);
    const list = EditPlanListResponseV1Schema.parse(
      (await call(service, "GET", `/api/projects/${snapshot.projectId}/ai/plans`)).json,
    );
    expect(list.plans.map((item) => item.id)).toEqual([ready.id]);
  });

  it("names a remote destination before the first transfer, once per project", async () => {
    const provider = new FakePlanningProvider({ id: "cloud", location: "remote" });
    const service = await launch([provider]);
    const snapshot = await project(service);
    const first = await disclose(service, snapshot, "cloud");
    expect(first).toMatchObject({
      firstTransfer: true,
      disclosure: { destination: "planner.example.test" },
    });
    await finished(
      service,
      snapshot.projectId,
      EditPlanResponseV1Schema.parse((await plan(service, snapshot, first.disclosure.id)).json).plan
        .id,
    );
    expect((await disclose(service, snapshot, "cloud")).firstTransfer).toBe(false);
    expect((await disclose(service, await project(service), "cloud")).firstTransfer).toBe(true);
  });

  it("sends nothing without a matching, current, unused review", async () => {
    const provider = new FakePlanningProvider();
    const service = await launch([provider]);
    const snapshot = await project(service);

    expect((await plan(service, snapshot, "ai-disclosure-nope")).json.error?.code).toBe(
      AI_SERVICE_ERROR_CODES.disclosureNotFound,
    );
    const ranged = await disclose(service, snapshot, "fake-planner", [
      { startUs: 0, endUs: 1_500_000 },
    ]);
    expect((await plan(service, snapshot, ranged.disclosure.id)).json.error?.code).toBe(
      AI_SERVICE_ERROR_CODES.disclosureMismatch,
    );

    // The project changes after the review: the context differs, so nothing is sent.
    const reviewed = await disclose(service, snapshot, "fake-planner");
    const undone = await call(service, "POST", `/api/projects/${snapshot.projectId}/history/undo`, {
      expectedRevision: snapshot.revision,
    });
    const current = ProjectSnapshotResponseSchema.parse(undone.json).snapshot;
    expect((await plan(service, snapshot, reviewed.disclosure.id)).json.error?.code).toBe(
      "REVISION_CONFLICT",
    );
    expect((await plan(service, current, reviewed.disclosure.id)).json.error?.code).toBe(
      AI_SERVICE_ERROR_CODES.contextChanged,
    );

    const fresh = await disclose(service, current, "fake-planner");
    expect((await plan(service, current, fresh.disclosure.id)).status).toBe(202);
    await service.api.aiPlans.whenIdle();
    expect((await plan(service, current, fresh.disclosure.id)).json.error?.code).toBe(
      AI_SERVICE_ERROR_CODES.disclosureUsed,
    );
    expect(provider.requests).toHaveLength(1);
    expect(
      (
        await call(service, "POST", `/api/projects/${snapshot.projectId}/ai/disclosures`, {
          providerId: "elsewhere",
          selectedRanges: [],
        })
      ).json.error?.code,
    ).toBe(AI_SERVICE_ERROR_CODES.providerUnknown);
  });

  it("explains unsupported requests and provider failures without changing anything", async () => {
    const answers: unknown[] = [
      { unsupported: "Color grading is not available.", items: [] },
      new Error("upstream 500: api_key=sk-SECRET-123"),
      { not: "a plan" },
      new Promise(() => undefined),
    ];
    const provider = new FakePlanningProvider({ respond: (_request, index) => answers[index] });
    const service = await launch([provider], 50);
    const snapshot = await project(service);
    const outcomes: [string, string | undefined][] = [];
    for (let index = 0; index < answers.length; index += 1) {
      const { disclosure } = await disclose(service, snapshot, "fake-planner");
      const created = EditPlanResponseV1Schema.parse(
        (await plan(service, snapshot, disclosure.id, `Request ${String(index)}`)).json,
      ).plan;
      const done = await finished(service, snapshot.projectId, created.id);
      expect(done.status).toBe("failed");
      expect(done.items).toEqual([]);
      outcomes.push([done.error?.code ?? "", done.error?.message]);
    }
    expect(outcomes.map(([code]) => code)).toEqual([
      AI_PLAN_ERROR_CODES.unsupported,
      AI_PLAN_ERROR_CODES.providerFailed,
      AI_PLAN_ERROR_CODES.invalidOutput,
      AI_PLAN_ERROR_CODES.providerTimeout,
    ]);
    expect(outcomes[0]?.[1]).toContain("Color grading is not available.");
    expect(outcomes.every(([, message]) => message?.endsWith("Nothing was changed."))).toBe(true);
    expect(JSON.stringify(outcomes)).not.toContain("SECRET");
    const after = await load(service, snapshot.projectId);
    expect([after.revision, after.variants]).toEqual([snapshot.revision, snapshot.variants]);
  });

  it("fails plans cut off by a crash as interrupted", async () => {
    const first = await launch([
      new FakePlanningProvider({ respond: () => new Promise(() => undefined) }),
    ]);
    const snapshot = await project(first);
    const { disclosure } = await disclose(first, snapshot, "fake-planner");
    const id = EditPlanResponseV1Schema.parse((await plan(first, snapshot, disclosure.id)).json)
      .plan.id;
    running.splice(running.indexOf(first), 1);
    first.handle.httpServer.closeAllConnections();
    await new Promise<void>((resolve) => first.handle.httpServer.close(() => resolve()));
    first.handle.storage.database.close();

    const second = await launch([new FakePlanningProvider()]);
    const recovered = await finished(second, snapshot.projectId, id);
    expect(recovered).toMatchObject({
      status: "failed",
      error: { code: AI_PLAN_ERROR_CODES.interrupted },
    });
  });
});

describe("Edit Plan decisions", () => {
  const explained = { summary: "Change", reason: "Because it helps." };

  /** The caption project and a plan of four items. */
  async function readyPlan() {
    const provider = new FakePlanningProvider({
      respond: () => ({
        items: [
          { op: "update_caption", clip: "track-3-clip-1", text: "Halves of a whole", ...explained },
          { op: "add_title_card", startUs: 0, endUs: 1_000_000, text: "Fractions", ...explained },
          { op: "remove_range", startUs: 0, endUs: 500_000, ...explained },
          { op: "add_emphasis", startUs: 1_500_000, endUs: 2_000_000, label: "Key", ...explained },
        ],
      }),
    });
    const service = await launch([provider]);
    const snapshot = await project(service);
    const { disclosure } = await disclose(service, snapshot, "fake-planner");
    const created = EditPlanResponseV1Schema.parse(
      (await plan(service, snapshot, disclosure.id)).json,
    ).plan;
    const ready = await finished(service, snapshot.projectId, created.id);
    expect(ready.items).toHaveLength(4);
    return { service, snapshot, ready };
  }

  async function decide(
    service: Service,
    snapshot: ProjectSnapshotV1,
    planId: string,
    decisions: { itemId: string; decision: "approved" | "rejected" }[],
    expectedRevision?: number,
  ) {
    return call(
      service,
      "POST",
      `/api/projects/${snapshot.projectId}/ai/plans/${planId}/decisions`,
      {
        decisions,
        expectedRevision: expectedRevision ?? (await load(service, snapshot.projectId)).revision,
      },
    );
  }

  const clipsOf = (snapshot: ProjectSnapshotV1, trackId: string) =>
    snapshot.variants[snapshot.activeVariantId]?.tracks.find((track) => track.id === trackId)
      ?.clips ?? [];

  it("applies only approved items, each as its own edit, re-anchored after removals", async () => {
    const { service, snapshot, ready } = await readyPlan();
    const [caption, title, removal, emphasis] = ready.items;
    if (
      caption === undefined ||
      title === undefined ||
      removal === undefined ||
      emphasis === undefined
    )
      throw new Error("Expected four items");

    // Approving the removal, the title card, and the emphasis in one request; the caption item is rejected.
    const response = await decide(service, snapshot, ready.id, [
      { itemId: title.id, decision: "approved" },
      { itemId: emphasis.id, decision: "approved" },
      { itemId: removal.id, decision: "approved" },
      { itemId: caption.id, decision: "rejected" },
    ]);
    expect(response.status).toBe(200);
    const decided = EditPlanDecisionResponseV1Schema.parse(response.json);
    expect(
      decided.results.map((item) => [
        item.itemId === caption.id
          ? "caption"
          : item.itemId === title.id
            ? "title"
            : item.itemId === removal.id
              ? "removal"
              : "emphasis",
        item.outcome,
      ]),
    ).toEqual([
      ["caption", "rejected"],
      ["removal", "applied"],
      ["title", "applied"],
      ["emphasis", "applied"],
    ]);
    expect(decided.plan.status).toBe("applied");
    expect(decided.plan.items.map((item) => item.decision)).toEqual([
      "rejected",
      "applied",
      "applied",
      "applied",
    ]);

    const after = await load(service, snapshot.projectId);
    // The removal ripples the caption from 1 s to 0.5 s; the rejected caption text is unchanged.
    expect(
      clipsOf(after, "track-caption-1").map((clip) => [
        clip.timelineStartUs,
        clip.generatedContent?.type === "caption" ? clip.generatedContent.text : "",
      ]),
    ).toEqual([[500_000, "Halves"]]);
    // The title card (plan time 0-1 s) and emphasis (1.5-2 s) are mapped through the removal.
    expect(
      clipsOf(after, "track-graphic-1")
        .map((clip) => [clip.generatedContent?.type, clip.timelineStartUs, clip.timelineDurationUs])
        .sort(),
    ).toEqual([
      ["emphasis", 1_000_000, 500_000],
      ["text", 0, 500_000],
    ]);
    // One Edit History entry per applied item, all by the AI, in the order applied.
    const entries = after.history.entries.slice(snapshot.history.entries.length);
    expect(entries.map((entry) => [entry.envelope.actor, entry.envelope.command.type])).toEqual([
      ["ai", "remove_timeline_range"],
      ["ai", "add_clip"],
      ["ai", "add_clip"],
    ]);
    expect(after.history.cursor).toBe(snapshot.history.cursor + 3);

    // Each applied item can be undone like any edit.
    const undone = await call(service, "POST", `/api/projects/${snapshot.projectId}/history/undo`, {
      expectedRevision: after.revision,
    });
    expect(
      clipsOf(ProjectSnapshotResponseSchema.parse(undone.json).snapshot, "track-graphic-1"),
    ).toHaveLength(1);
  });

  it("tracks status as items are decided and treats repeats as replays", async () => {
    const { service, snapshot, ready } = await readyPlan();
    const [caption, title, removal, emphasis] = ready.items;
    if (
      caption === undefined ||
      title === undefined ||
      removal === undefined ||
      emphasis === undefined
    )
      throw new Error("Expected four items");
    const status = async (decisions: { itemId: string; decision: "approved" | "rejected" }[]) =>
      EditPlanDecisionResponseV1Schema.parse(
        (await decide(service, snapshot, ready.id, decisions)).json,
      ).plan.status;

    expect(await status([{ itemId: caption.id, decision: "approved" }])).toBe("partially_applied");
    expect(await status([{ itemId: title.id, decision: "rejected" }])).toBe("partially_applied");
    // Approving an applied item again is a replay, not a second edit.
    const entriesBefore = (await load(service, snapshot.projectId)).history.entries.length;
    const replay = EditPlanDecisionResponseV1Schema.parse(
      (await decide(service, snapshot, ready.id, [{ itemId: caption.id, decision: "approved" }]))
        .json,
    );
    expect(replay.results).toEqual([{ itemId: caption.id, outcome: "applied", message: null }]);
    expect((await load(service, snapshot.projectId)).history.entries).toHaveLength(entriesBefore);
    // Contradicting an earlier decision is refused.
    expect(
      (await decide(service, snapshot, ready.id, [{ itemId: caption.id, decision: "rejected" }]))
        .json.error?.code,
    ).toBe(AI_SERVICE_ERROR_CODES.itemDecided);
    expect(
      (await decide(service, snapshot, ready.id, [{ itemId: title.id, decision: "approved" }])).json
        .error?.code,
    ).toBe(AI_SERVICE_ERROR_CODES.itemDecided);
    expect(
      await status([
        { itemId: removal.id, decision: "rejected" },
        { itemId: emphasis.id, decision: "rejected" },
      ]),
    ).toBe("applied");
    expect((await load(service, snapshot.projectId)).variants).not.toEqual(snapshot.variants);
  });

  it("rejecting everything leaves the project unchanged and cancels the plan", async () => {
    const { service, snapshot, ready } = await readyPlan();
    const before = await load(service, snapshot.projectId);
    const decided = EditPlanDecisionResponseV1Schema.parse(
      (
        await decide(
          service,
          snapshot,
          ready.id,
          ready.items.map((item) => ({ itemId: item.id, decision: "rejected" as const })),
        )
      ).json,
    );
    expect(decided.plan.status).toBe("cancelled");
    expect(decided.results.every((item) => item.outcome === "rejected")).toBe(true);
    expect(await load(service, snapshot.projectId)).toEqual(before);
  });

  it("marks items stale when the timeline changed another way and never applies them", async () => {
    const { service, snapshot, ready } = await readyPlan();
    const current = await load(service, snapshot.projectId);
    const manual = await call(
      service,
      "POST",
      `/api/projects/${snapshot.projectId}/commands`,
      {
        envelope: {
          id: "manual",
          idempotencyKey: `manual-${snapshot.projectId}`,
          expectedRevision: current.revision,
          actor: "creator",
          command: {
            type: "delete_clip",
            variantId: current.activeVariantId,
            trackId: "track-caption-1",
            clipId: "caption-1",
          },
        },
      },
      false,
    );
    const changed = ProjectSnapshotResponseSchema.parse(manual.json).snapshot;

    // Reading the plan shows its pending items as out of date.
    const read = EditPlanResponseV1Schema.parse(
      (await call(service, "GET", `/api/projects/${snapshot.projectId}/ai/plans/${ready.id}`)).json,
    ).plan;
    expect(read.items.map((item) => item.decision)).toEqual(["stale", "stale", "stale", "stale"]);
    expect(read.status).toBe("cancelled");

    const first = ready.items[0];
    if (first === undefined) throw new Error("No item");
    const response = EditPlanDecisionResponseV1Schema.parse(
      (await decide(service, changed, ready.id, [{ itemId: first.id, decision: "approved" }])).json,
    );
    expect(response.results).toEqual([
      {
        itemId: first.id,
        outcome: "stale",
        message: expect.stringContaining("Ask for a new plan") as string,
      },
    ]);
    expect(await load(service, snapshot.projectId)).toEqual(changed);
  });

  it("re-anchors items approved in later requests after a removal was applied", async () => {
    const { service, snapshot, ready } = await readyPlan();
    const [caption, title] = ready.items;
    if (caption === undefined || title === undefined) throw new Error("Expected items");
    // The removal is approved first, in its own request.
    const removal = await decide(service, snapshot, ready.id, [
      { itemId: ready.items[2]?.id ?? "", decision: "approved" },
    ]);
    expect(removal.status).toBe(200);
    const result = EditPlanDecisionResponseV1Schema.parse(
      (
        await decide(service, snapshot, ready.id, [
          { itemId: caption.id, decision: "approved" },
          { itemId: title.id, decision: "approved" },
        ])
      ).json,
    );
    expect(result.results.map((item) => item.outcome)).toEqual(["applied", "applied"]);
    expect(result.plan.items.map((item) => item.decision)).toEqual([
      "applied",
      "applied",
      "applied",
      "pending",
    ]);
  });

  it("refuses stale revisions, unknown items, and plans that are not ready", async () => {
    const { service, snapshot, ready } = await readyPlan();
    const item = ready.items[0];
    if (item === undefined) throw new Error("No item");
    expect(
      (await decide(service, snapshot, ready.id, [{ itemId: item.id, decision: "approved" }], 999))
        .json.error?.code,
    ).toBe("REVISION_CONFLICT");
    expect(
      (await decide(service, snapshot, ready.id, [{ itemId: "nope", decision: "approved" }])).json
        .error?.code,
    ).toBe(AI_SERVICE_ERROR_CODES.itemNotFound);
    expect(
      (
        await decide(service, snapshot, ready.id, [
          { itemId: item.id, decision: "approved" },
          { itemId: item.id, decision: "rejected" },
        ])
      ).status,
    ).toBe(422);
    expect(
      (await decide(service, snapshot, "plan-nope", [{ itemId: item.id, decision: "approved" }]))
        .json.error?.code,
    ).toBe(AI_SERVICE_ERROR_CODES.planNotFound);
  });
});
