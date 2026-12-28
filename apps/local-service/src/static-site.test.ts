import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { startLocalService, type LocalServiceHandle } from "./server.js";
import { EDITOR_CONTENT_SECURITY_POLICY } from "./static-site.js";

let workspace: string;
let service: LocalServiceHandle | null = null;

const PAGE = "<!doctype html><title>OpenCut</title>";
const SECRET = "outside the editor folder";

function get(
  path: string,
  method = "GET",
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: IncomingHttpHeaders; text: string }> {
  const target = service;
  if (target === null) throw new Error("No service");
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: target.host, port: target.port, method, path, headers, agent: false },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-static-")));
  const site = join(workspace, "site");
  await mkdir(join(site, "assets"), { recursive: true });
  await writeFile(join(site, "index.html"), PAGE);
  await writeFile(join(site, "assets", "app-1234.js"), "console.log('editor');");
  await writeFile(join(workspace, "secret.txt"), SECRET);
  // A link inside the editor folder that points out of it is never followed.
  await symlink(join(workspace, "secret.txt"), join(site, "assets", "linked.txt"));
  service = await startLocalService({
    dataRoot: join(workspace, "data"),
    editorRoot: site,
  });
});

afterEach(async () => {
  await service?.close();
  service = null;
  await rm(workspace, { recursive: true, force: true });
});

describe("serving the editor", () => {
  it("serves the page with a strict policy and its assets with long caching", async () => {
    const page = await get("/");
    expect(page.status).toBe(200);
    expect(page.text).toBe(PAGE);
    expect(page.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(page.headers["content-security-policy"]).toBe(EDITOR_CONTENT_SECURITY_POLICY);
    expect(page.headers["x-frame-options"]).toBe("DENY");
    expect(page.headers["cache-control"]).toBe("no-store");

    const script = await get("/assets/app-1234.js");
    expect(script.status).toBe(200);
    expect(script.headers["content-type"]).toBe("text/javascript; charset=utf-8");
    expect(script.headers["cache-control"]).toContain("immutable");
    expect(script.headers["x-content-type-options"]).toBe("nosniff");

    const head = await get("/", "HEAD");
    expect(head.status).toBe(200);
    expect(head.text).toBe("");
  });

  it("answers editor pages with index.html and missing assets with 404", async () => {
    expect((await get("/projects/recent")).text).toBe(PAGE);
    expect((await get("/assets/missing.js")).status).toBe(404);
  });

  it("never serves a file outside the editor folder", async () => {
    for (const path of [
      "/assets/linked.txt",
      "/assets/..%2f..%2fsecret.txt",
      "/assets/%2e%2e/%2e%2e/secret.txt",
      "/..%5c..%5csecret.txt",
      "/%00index.html",
    ]) {
      const result = await get(path);
      expect(result.text, path).not.toContain(SECRET);
      expect([400, 404], path).toContain(result.status);
    }
  });

  it("leaves the API protected: it is not served from the folder and needs the token", async () => {
    expect((await get("/api/health")).status).toBe(200);
    const projects = await get("/api/projects");
    expect(projects.status).not.toBe(200);
    expect(projects.text).not.toContain("<!doctype");
    expect((await get("/api")).text).not.toContain("<!doctype");
  });

  it("still refuses other sites and non-loopback hosts", async () => {
    expect((await get("/", "GET", { Origin: "https://evil.example" })).status).toBe(403);
    expect((await get("/", "GET", { Host: "evil.example" })).status).toBe(400);
    // Only reading is allowed outside the API.
    expect((await get("/", "POST")).status).not.toBe(200);
  });
});
