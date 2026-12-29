import { delimiter, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  buildMinimalEnvironment,
  environmentValuesForRedaction,
  nodeRuntimeVariables,
} from "./environment.js";
import { MEDIA_PROCESS_ERROR_CODES } from "./errors.js";
import { resolveMediaExecutable } from "./executables.js";
import { createTestWorkspace, type TestWorkspace } from "./testing/workspace.js";

describe("buildMinimalEnvironment", () => {
  const source = {
    Path: "C:\\tools\\ffmpeg\\bin",
    SystemRoot: "C:\\Windows",
    TEMP: "C:\\Temp",
    OPENAI_API_KEY: "sk-test-secret-value",
    OPENCUT_SESSION_TOKEN: "session-secret",
    HOME: "/home/creator",
  };

  it("forwards only the Windows allowlist, matching names case-insensitively", () => {
    expect(buildMinimalEnvironment(source, "win32")).toEqual({
      PATH: "C:\\tools\\ffmpeg\\bin",
      SYSTEMROOT: "C:\\Windows",
      TEMP: "C:\\Temp",
      AV_LOG_FORCE_NOCOLOR: "1",
    });
  });

  it("forwards only PATH and TMPDIR on POSIX", () => {
    expect(
      buildMinimalEnvironment({ PATH: "/usr/bin", TMPDIR: "/tmp", AWS_SECRET: "x" }, "linux"),
    ).toEqual({ PATH: "/usr/bin", TMPDIR: "/tmp", AV_LOG_FORCE_NOCOLOR: "1" });
  });

  it("lists environment values for redaction, longest first, ignoring short values", () => {
    const values = environmentValuesForRedaction({ A: "1", B: "session-secret", C: "abcdefghij" });
    expect(values).toEqual(["session-secret", "abcdefghij"]);
  });
});

describe("resolveMediaExecutable", () => {
  let ws: TestWorkspace;

  beforeEach(async () => {
    ws = await createTestWorkspace();
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  const missing = expect.objectContaining({ code: MEDIA_PROCESS_ERROR_CODES.binaryMissing });

  it("prefers an explicit absolute path and rejects invalid explicit paths", async () => {
    const ffprobe = await ws.writeFakeExecutable("ffprobe");
    await expect(resolveMediaExecutable("ffprobe", { explicitPath: ffprobe })).resolves.toBe(
      ffprobe,
    );
    await expect(
      resolveMediaExecutable("ffprobe", { explicitPath: join(ws.binRoot, "missing.exe") }),
    ).rejects.toEqual(missing);
    await expect(resolveMediaExecutable("ffprobe", { explicitPath: "ffprobe" })).rejects.toEqual(
      missing,
    );
  });

  it("searches absolute PATH entries and skips relative ones", async () => {
    const ffmpeg = await ws.writeFakeExecutable("ffmpeg");
    const environment = { PATH: ["relative-dir", ws.outsideRoot, ws.binRoot].join(delimiter) };
    await expect(resolveMediaExecutable("ffmpeg", { environment })).resolves.toBe(ffmpeg);
  });

  it("reports a missing binary with a clear message when PATH has no match", async () => {
    const error = await resolveMediaExecutable("ffmpeg", {
      environment: { PATH: ws.outsideRoot },
    }).catch((caught: unknown) => caught);
    expect(error).toEqual(missing);
    expect((error as Error).message).toMatch(/ffmpeg was not found on PATH/);
  });
});

describe("nodeRuntimeVariables", () => {
  it("keeps workers on Electron's Node.js only inside the desktop app", () => {
    expect(nodeRuntimeVariables({ electron: "45.8.2" }, { ELECTRON_RUN_AS_NODE: "1" })).toEqual({
      ELECTRON_RUN_AS_NODE: "1",
    });
    expect(nodeRuntimeVariables({}, { ELECTRON_RUN_AS_NODE: "1" })).toEqual({});
    expect(nodeRuntimeVariables({ electron: "45.8.2" }, {})).toEqual({});
    expect(
      nodeRuntimeVariables(
        { electron: "45.8.2" },
        { ELECTRON_RUN_AS_NODE: "1", LD_LIBRARY_PATH: "/opt/OpenCut/lib", API_KEY: "secret" },
      ),
    ).toEqual({ ELECTRON_RUN_AS_NODE: "1", LD_LIBRARY_PATH: "/opt/OpenCut/lib" });
  });
});
