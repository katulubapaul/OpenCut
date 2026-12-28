import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { getStoragePaths } from "@opencut/project-store/paths";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  projectDirectoryPathsFor,
  resolvePathWithinRoot,
  resolvePathWithinRoots,
} from "./paths.js";

let workspace: string;
let root: string;

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-paths-")));
  root = join(workspace, "root");
  await mkdir(join(root, "media"), { recursive: true });
  await mkdir(join(workspace, "outside"), { recursive: true });
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

const outsideRoot = expect.objectContaining({ status: 403, code: "PATH_OUTSIDE_ALLOWED_ROOT" });
const invalidPath = expect.objectContaining({ status: 400, code: "INVALID_PATH" });

describe("resolvePathWithinRoot", () => {
  it("returns canonical paths for existing and not-yet-created files inside the root", async () => {
    await expect(resolvePathWithinRoot(root, "media")).resolves.toBe(join(root, "media"));
    await expect(resolvePathWithinRoot(root, join(root, "renders", "out.mp4"))).resolves.toBe(
      join(root, "renders", "out.mp4"),
    );
    await expect(
      resolvePathWithinRoot(root, pathToFileURL(join(root, "media", "a.mp4")).href),
    ).resolves.toBe(join(root, "media", "a.mp4"));
  });

  it("rejects relative traversal, absolute escapes, and sibling-prefix directories", async () => {
    await expect(resolvePathWithinRoot(root, "../outside/file.mp4")).rejects.toThrow(outsideRoot);
    await expect(resolvePathWithinRoot(root, "media/../../outside")).rejects.toThrow(outsideRoot);
    await expect(resolvePathWithinRoot(root, join(workspace, "outside", "x.mp4"))).rejects.toThrow(
      outsideRoot,
    );
    await expect(resolvePathWithinRoot(root, `${root}-evil${"/"}x.mp4`)).rejects.toThrow(
      outsideRoot,
    );
  });

  it("rejects links that point outside the root", async () => {
    await symlink(join(workspace, "outside"), join(root, "escape"), "junction");
    await expect(resolvePathWithinRoot(root, "escape/secret.txt")).rejects.toThrow(outsideRoot);
  });

  it("rejects null bytes, empty paths, and non-file URI schemes", async () => {
    await expect(resolvePathWithinRoot(root, "media/a\0.mp4")).rejects.toThrow(invalidPath);
    await expect(resolvePathWithinRoot(root, "")).rejects.toThrow(invalidPath);
    await expect(resolvePathWithinRoot(root, "https://example.com/a.mp4")).rejects.toThrow(
      invalidPath,
    );
  });

  it("accepts a path inside any of several roots", async () => {
    const other = join(workspace, "outside");
    await expect(resolvePathWithinRoots([root, other], join(other, "clip.mov"))).resolves.toBe(
      join(other, "clip.mov"),
    );
  });
});

describe("projectDirectoryPathsFor", () => {
  it("uses project-store conventions and rejects traversal identifiers", () => {
    const storage = getStoragePaths(root);
    expect(projectDirectoryPathsFor(storage, "project_1").renderOutputRoot).toBe(
      join(root, "projects", "project_1", "renders"),
    );

    for (const projectId of ["..", "../x", "a/b", "a\\b", ""]) {
      expect(() => projectDirectoryPathsFor(storage, projectId)).toThrow(
        expect.objectContaining({ status: 400, code: "INVALID_PROJECT_ID" }),
      );
    }
  });
});
