import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CONTRACT_SCHEMA_VERSION, ProjectSnapshotV1Schema } from "@opencut/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";

// The editor's real client and response schemas, so these tests pin the shared contract.
import {
  RecoveryDecisionResponseSchema,
  RecoveryStateResponseSchema,
} from "../../../editor-web/src/api/responses.js";
import { createServiceClient } from "../../../editor-web/src/api/service-client.js";
import { startProjectService } from "../projects/project-api.js";
import type { LocalServiceHandle } from "../server.js";
import { readPreviousSession, sessionMarkerPath } from "./session-marker.js";

let dataRoot: string;
const handles: LocalServiceHandle[] = [];

async function start(): Promise<LocalServiceHandle> {
  const { handle } = await startProjectService({ dataRoot });
  handles.push(handle);
  return handle;
}

async function post(
  service: LocalServiceHandle,
  path: string,
  body: unknown,
  key: string | null,
): Promise<{ status: number; headers: Headers; json: unknown }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${service.sessionToken}`,
    "Content-Type": "application/json",
  };
  if (key !== null) headers["Idempotency-Key"] = key;
  const response = await fetch(`${service.origin}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
  return { status: response.status, headers: response.headers, json: await response.json() };
}

/** Rewrites the marker as if the service had stopped without a graceful shutdown. */
async function simulateCrash(): Promise<void> {
  const path = sessionMarkerPath(dataRoot);
  const marker = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  await writeFile(path, JSON.stringify({ ...marker, state: "active", endedAt: null }));
}

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), "opencut-recovery-api-"));
});

afterEach(async () => {
  await Promise.all(handles.splice(0).map((handle) => handle.close()));
  await rm(dataRoot, { recursive: true, force: true });
});

describe("recovery API", () => {
  it("requires the session token and reports no offers on a first launch", async () => {
    const service = await start();
    const anonymous = await fetch(`${service.origin}/api/recovery`);
    expect(anonymous.status).toBe(401);

    const client = createServiceClient({
      baseUrl: service.origin,
      sessionToken: service.sessionToken,
    });
    expect(await client.getRecovery()).toEqual({
      status: "ready",
      previousSession: "none",
      offers: [],
    });

    await service.close();
    expect((await readPreviousSession(dataRoot)).outcome).toBe("clean");
  });

  it("offers recovery after an unexpected exit and accepts it idempotently", async () => {
    const first = await start();
    const client = createServiceClient({ baseUrl: first.origin, sessionToken: first.sessionToken });
    const created = await client.createProject({ name: "Lesson", autosaveInactivityMs: 60_000 });
    const track = created.variants[created.activeVariantId]?.tracks.find(
      (candidate) => candidate.kind === "caption",
    );
    if (track === undefined) throw new Error("No caption track");
    await client.applyCommand(created.projectId, {
      id: "command-1",
      idempotencyKey: "command-key-1",
      expectedRevision: 0,
      actor: "creator",
      command: {
        type: "add_clip",
        variantId: created.activeVariantId,
        trackId: track.id,
        clip: {
          id: "caption-1",
          assetId: null,
          timelineStartUs: 0,
          timelineDurationUs: 1_000_000,
          sourceStartUs: 0,
          sourceDurationUs: 1_000_000,
          transform: null,
          gain: null,
          generatedContent: {
            type: "caption",
            text: "Welcome",
            style: {
              fontFamily: "Inter",
              fontSizePx: 48,
              color: "#ffffff",
              backgroundColor: null,
              align: "center",
            },
          },
        },
      },
    });
    await first.close();
    await simulateCrash();

    const second = await start();
    const secondClient = createServiceClient({
      baseUrl: second.origin,
      sessionToken: second.sessionToken,
    });
    const state = RecoveryStateResponseSchema.parse(await secondClient.getRecovery());
    expect(state.previousSession).toBe("unclean");
    expect(state.offers).toEqual([
      expect.objectContaining({ projectId: created.projectId, kind: "review", canAccept: true }),
    ]);

    const path = `/api/recovery/${created.projectId}/decision`;
    const body = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      decision: "accept",
      idempotencyKey: "k1",
    };
    expect((await post(second, path, body, null)).status).toBe(400);
    expect((await post(second, path, body, "other")).status).toBe(400);

    const accepted = await post(second, path, body, "k1");
    expect(accepted.status).toBe(200);
    expect(RecoveryDecisionResponseSchema.parse(accepted.json)).toMatchObject({
      projectId: created.projectId,
      decision: "accepted",
      revision: 1,
    });

    const retried = await post(second, path, body, "k1");
    expect(retried.status).toBe(200);
    expect(retried.headers.get("Idempotent-Replayed")).toBe("true");
    expect(retried.json).toEqual(accepted.json);

    const missing = await post(second, path, { ...body, idempotencyKey: "k2" }, "k2");
    expect(missing.status).toBe(404);
    expect(
      z.object({ error: z.object({ code: z.string() }).passthrough() }).parse(missing.json),
    ).toMatchObject({ error: { code: "RECOVERY_OFFER_NOT_FOUND" } });

    expect((await secondClient.getRecovery()).offers).toEqual([]);
    expect(
      ProjectSnapshotV1Schema.parse(await secondClient.loadProject(created.projectId)),
    ).toMatchObject({ projectId: created.projectId, revision: 1 });
  });
});
