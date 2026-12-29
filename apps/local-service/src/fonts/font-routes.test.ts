import { mkdtemp, rm } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { startLocalService, type LocalServiceHandle } from "../server.js";
import { fontRoutes } from "./font-routes.js";

let dataRoot: string;
let service: LocalServiceHandle;

function get(path: string): Promise<{ status: number; type: string | undefined; bytes: number }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: service.host, port: service.port, path, agent: false },
      (res) => {
        let bytes = 0;
        res.on("data", (chunk: Buffer) => (bytes += chunk.length));
        res.on("end", () =>
          resolve({ status: res.statusCode ?? 0, type: res.headers["content-type"], bytes }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), "opencut-fonts-"));
  service = await startLocalService({ dataRoot, routes: () => fontRoutes() });
});

afterEach(async () => {
  await service.close();
  await rm(dataRoot, { recursive: true, force: true });
});

describe("font routes", () => {
  it("serves Bundled Fonts and licences without the session token", async () => {
    const font = await get("/api/fonts/Inter.ttf");
    expect([font.status, font.type]).toEqual([200, "font/ttf"]);
    expect(font.bytes).toBeGreaterThan(100_000);
    expect((await get("/api/fonts/Inter-OFL.txt")).type).toBe("text/plain; charset=utf-8");
  });

  it("serves nothing else", async () => {
    for (const path of [
      "/api/fonts/package.json",
      "/api/fonts/..%2Fpackage.json",
      "/api/fonts/x.ttf",
    ]) {
      expect((await get(path)).status, path).not.toBe(200);
    }
  });
});
