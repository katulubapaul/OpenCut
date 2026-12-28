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
