import { symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MEDIA_PROCESS_ERROR_CODES } from "./errors.js";
import { resolveMediaInputPath, resolveMediaOutputPath } from "./paths.js";
import { createTestWorkspace, type TestWorkspace } from "./testing/workspace.js";

let ws: TestWorkspace;

beforeEach(async () => {
  ws = await createTestWorkspace();
});

afterEach(async () => {
  await ws.cleanup();
});

const rejected = expect.objectContaining({ code: MEDIA_PROCESS_ERROR_CODES.pathRejected });

describe("resolveMediaInputPath", () => {
  it("accepts existing files in the project and registered media roots, including file: URIs", async () => {
    const projectFile = join(ws.proxyRoot, "a.mp4");
    const mediaFile = join(ws.mediaRoot, "lecture & notes; $(x).mp4");
    await writeFile(projectFile, "x");
    await writeFile(mediaFile, "x");

    await expect(resolveMediaInputPath(ws.policy, projectFile)).resolves.toBe(projectFile);
    await expect(resolveMediaInputPath(ws.policy, pathToFileURL(mediaFile).href)).resolves.toBe(
      mediaFile,
    );
  });

  it("rejects relative paths, traversal, other schemes, and files outside the roots", async () => {
    const outsideFile = join(ws.outsideRoot, "secret.mp4");
    await writeFile(outsideFile, "x");

    await expect(resolveMediaInputPath(ws.policy, "proxies/a.mp4")).rejects.toEqual(rejected);
    await expect(
      resolveMediaInputPath(ws.policy, join(ws.projectRoot, "..", "..", "outside", "secret.mp4")),
    ).rejects.toEqual(rejected);
    await expect(resolveMediaInputPath(ws.policy, "https://example.com/a.mp4")).rejects.toEqual(
      rejected,
    );
    await expect(resolveMediaInputPath(ws.policy, outsideFile)).rejects.toEqual(rejected);
    await expect(resolveMediaInputPath(ws.policy, `${ws.proxyRoot}\0.mp4`)).rejects.toEqual(
      rejected,
    );
  });

  it("rejects symbolic links that escape the roots", async () => {
    const outsideFile = join(ws.outsideRoot, "secret.mp4");
    await writeFile(outsideFile, "x");
    const link = join(ws.proxyRoot, "link");
    try {
      await symlink(ws.outsideRoot, link, "junction");
    } catch {
      return; // Creating links can require elevated rights on some systems.
    }
    await expect(resolveMediaInputPath(ws.policy, join(link, "secret.mp4"))).rejects.toEqual(
      rejected,
    );
  });

  it("reports a missing or non-file input separately from a rejected path", async () => {
    const missing = expect.objectContaining({ code: MEDIA_PROCESS_ERROR_CODES.inputMissing });
    await expect(resolveMediaInputPath(ws.policy, join(ws.proxyRoot, "nope.mp4"))).rejects.toEqual(
      missing,
    );
    await expect(resolveMediaInputPath(ws.policy, ws.proxyRoot)).rejects.toEqual(missing);
  });
});

describe("resolveMediaOutputPath", () => {
  it("accepts new files in the temporary, proxy, and render roots", async () => {
    for (const root of [ws.temporaryRoot, ws.proxyRoot, ws.renderOutputRoot]) {
      const target = join(root, "nested", "out.mp4");
      await expect(resolveMediaOutputPath(ws.policy, target)).resolves.toBe(target);
    }
  });

  it("rejects the snapshot root, media roots, root directories, and outside paths", async () => {
    for (const target of [
      join(ws.snapshotRoot, "out.mp4"),
      join(ws.mediaRoot, "out.mp4"),
      join(ws.projectRoot, "out.mp4"),
      join(ws.outsideRoot, "out.mp4"),
      join(ws.renderOutputRoot, "..", "snapshots", "out.mp4"),
      ws.renderOutputRoot,
    ]) {
      await expect(resolveMediaOutputPath(ws.policy, target)).rejects.toEqual(rejected);
    }
  });
});
