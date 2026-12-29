import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { serviceEnvironment } from "./service-env.js";
import { ServiceStartError, startLocalService, type RunningService } from "./service-process.js";

// The real Local Service, as built by `npm run build --workspace=@opencut/local-service`
// (the root `pretest` builds it).
const SERVICE_ENTRY = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../local-service/dist/main.js",
);

let dataRoot: string;
const running: RunningService[] = [];

beforeEach(async () => {
  dataRoot = await mkdtemp(join(tmpdir(), "opencut-desktop-"));
});

afterEach(async () => {
  for (const service of running.splice(0)) await service.stop(2_000);
  await rm(dataRoot, { recursive: true, force: true });
});

function realServiceEnv(): NodeJS.ProcessEnv {
  return serviceEnvironment({
    base: {
      PATH: process.env.PATH,
      OPENCUT_DATA_ROOT: dataRoot,
      OPENCUT_MEDIA_ROOTS: dataRoot,
      OPENCUT_SECRET_STORE: "memory",
    },
    editorRoot: join(dataRoot, "no-editor"),
    bundledToolsDir: null,
    platform: process.platform,
    runAsNode: false,
  });
}

async function startReal(spawnHook?: (child: ChildProcess) => void): Promise<RunningService> {
  const service = await startLocalService({
    execPath: process.execPath,
    entryPath: SERVICE_ENTRY,
    env: realServiceEnv(),
    readyTimeoutMs: 20_000,
    ...(spawnHook === undefined
      ? {}
      : {
          spawn: (command, args, options) => {
            const child = spawn(command, args, options);
            spawnHook(child);
            return child;
          },
        }),
  });
  running.push(service);
  return service;
}

async function script(source: string): Promise<string> {
  const path = join(dataRoot, `script-${String(Math.random()).slice(2)}.mjs`);
  await writeFile(path, source);
  return path;
}

describe("the Local Service under the desktop app", () => {
  it("reports its loopback address privately, serves the session, and stops cleanly", async () => {
    const service = await startReal();
    const { origin, sessionToken, editor } = service.ready;
    expect(origin).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(editor).toBe(false);
    // The token is sent over the IPC channel only, never in the service's output.
    expect(service.recentOutput().join("\n")).not.toContain(sessionToken);

    const projects = await fetch(`${origin}/api/projects`, {
      headers: { Authorization: `Bearer ${sessionToken}` },
    });
    expect(projects.status).toBe(200);

    expect(await service.stop()).toEqual({ code: 0, signal: null });
    running.splice(running.indexOf(service), 1);

    // The stop was graceful: the next launch does not offer crash recovery.
    const next = await startReal();
    const recovery = await fetch(`${next.ready.origin}/api/recovery`, {
      headers: { Authorization: `Bearer ${next.ready.sessionToken}` },
    });
    expect(await recovery.json()).toMatchObject({ previousSession: "clean", offers: [] });
  }, 60_000);

  it("stops when the desktop app goes away without asking", async () => {
    let child: ChildProcess | null = null;
    const service = await startReal((spawned) => {
      child = spawned;
    });
    (child as ChildProcess | null)?.disconnect();
    expect((await service.exited).code).toBe(0);
  }, 60_000);
});

describe("service supervision", () => {
  it("reports a service that stops while starting, with its last output", async () => {
    const entryPath = await script(
      "console.error('The database is locked.'); process.exitCode = 3;",
    );
    const failure = startLocalService({ execPath: process.execPath, entryPath, env: {} });
    await expect(failure).rejects.toBeInstanceOf(ServiceStartError);
    await expect(failure).rejects.toMatchObject({
      message: "OpenCut's local service stopped while starting (exit code 3).",
      output: ["The database is locked."],
    });
  });

  it("gives up on a service that never says it is ready, ignoring malformed messages", async () => {
    const entryPath = await script(`
      process.send({ type: "opencut-service-ready", origin: "http://example.com", sessionToken: "t", editor: true });
      process.send({ type: "opencut-service-ready", origin: "http://127.0.0.1:1", sessionToken: "", editor: true });
      setInterval(() => {}, 1000);
    `);
    await expect(
      startLocalService({ execPath: process.execPath, entryPath, env: {}, readyTimeoutMs: 1_000 }),
    ).rejects.toMatchObject({ message: "OpenCut's local service did not start in time." });
  });

  it("kills a service that does not stop when asked", async () => {
    const entryPath = await script(`
      process.on("message", () => {});
      process.send({ type: "opencut-service-ready", origin: "http://127.0.0.1:9", sessionToken: "t", editor: true });
      setInterval(() => {}, 1000);
    `);
    const service = await startLocalService({ execPath: process.execPath, entryPath, env: {} });
    const exit = await service.stop(300);
    expect(exit.signal).toBe("SIGKILL");
  });
});
