import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CONTRACT_SCHEMA_VERSION, type BrandKitV1 } from "@opencut/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LocalServiceHandle } from "../server.js";
import { startProjectService } from "../projects/project-api.js";

let root: string;
let service: LocalServiceHandle;

async function start() {
  ({ handle: service } = await startProjectService({ dataRoot: join(root, "data") }, {}));
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "opencut-brand-"));
  await start();
});

afterEach(async () => {
  await service.close();
  await rm(root, { recursive: true, force: true });
});

const call = (method: string, body?: unknown) =>
  fetch(`${service.origin}/api/brand-kit`, {
    method,
    headers: {
      Authorization: `Bearer ${service.sessionToken}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json", "Idempotency-Key": "k" }),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

const KIT: BrandKitV1 = {
  name: "Hill School",
  colors: { text: "#1b2a4a", accent: "#ffc83d" },
  headingFontId: "montserrat",
  bodyFontId: "inter",
  logo: {
    sourceUri: "C:\\\\Brand\\\\logo.png",
    corner: "top_right",
    sizePercent: 12,
    opacity: 0.9,
  },
  introUri: "C:\\\\Brand\\\\intro.mp4",
  outroUri: null,
};

describe("the brand kit", () => {
  it("is empty at first, then kept across restarts until removed", async () => {
    expect(await (await call("GET")).json()).toEqual({ brandKit: null });
    const saved = await call("PUT", { schemaVersion: CONTRACT_SCHEMA_VERSION, brandKit: KIT });
    expect(saved.status).toBe(200);
    await service.close();
    await start();
    expect(await (await call("GET")).json()).toEqual({ brandKit: KIT });
    await call("PUT", { schemaVersion: CONTRACT_SCHEMA_VERSION, brandKit: null });
    expect(await (await call("GET")).json()).toEqual({ brandKit: null });
  });

  it("refuses an invalid kit, needs the session, and reads a damaged file as none", async () => {
    const bad = await call("PUT", {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      brandKit: { ...KIT, colors: { text: "navy", accent: "#ffc83d" } },
    });
    expect(bad.status).toBe(400);
    expect((await fetch(`${service.origin}/api/brand-kit`)).status).toBe(401);
    await writeFile(join(root, "data", "brand-kit.json"), "{ not json");
    expect(await (await call("GET")).json()).toEqual({ brandKit: null });
    await call("PUT", { schemaVersion: CONTRACT_SCHEMA_VERSION, brandKit: KIT });
    expect(JSON.parse(await readFile(join(root, "data", "brand-kit.json"), "utf8"))).toEqual(KIT);
  });
});
