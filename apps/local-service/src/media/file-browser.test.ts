import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FileListingResponseV1Schema } from "@opencut/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ServiceError } from "../errors.js";
import { FileBrowser, mediaKindOf } from "./file-browser.js";

let workspace: string;
let videos: string;

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-files-")));
  videos = join(workspace, "Videos");
  await mkdir(join(videos, "Lesson 10"), { recursive: true });
  await mkdir(join(videos, "Lesson 2"), { recursive: true });
  await writeFile(join(videos, "intro.MP4"), "0123456789");
  await writeFile(join(videos, "notes.txt"), "notes");
  await writeFile(join(videos, ".hidden.mp4"), "x");
  await mkdir(join(workspace, "private"), { recursive: true });
  await writeFile(join(workspace, "private", "secret.mp4"), "secret");
  // Links that lead out of the allowed folder are never listed.
  await symlink(join(workspace, "private"), join(videos, "linked-folder"));
  await symlink(join(workspace, "private", "secret.mp4"), join(videos, "linked.mp4"));
  // A link to a file inside the allowed folder is fine.
  await symlink(join(videos, "intro.MP4"), join(videos, "shortcut.mp4"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

async function refusal(promise: Promise<unknown>): Promise<ServiceError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ServiceError) return error;
    throw error;
  }
  throw new Error("Expected a refusal");
}

describe("FileBrowser", () => {
  it("starts at the import folders", async () => {
    const listing = await new FileBrowser([videos, join(workspace, "gone")]).list(undefined);
    expect(FileListingResponseV1Schema.parse(listing)).toEqual({
      path: null,
      parent: null,
      entries: [expect.objectContaining({ name: "Videos", path: videos, kind: "directory" })],
      truncated: false,
    });
  });

  it("lists folders first, in natural order, and marks media files", async () => {
    const listing = await new FileBrowser([videos]).list(videos);
    expect(listing.path).toBe(videos);
    // The top of an import folder has no parent to go up to.
    expect(listing.parent).toBeNull();
    expect(listing.entries.map((entry) => [entry.name, entry.kind, entry.media])).toEqual([
      ["Lesson 2", "directory", null],
      ["Lesson 10", "directory", null],
      ["intro.MP4", "file", "video"],
      ["notes.txt", "file", null],
      ["shortcut.mp4", "file", "video"],
    ]);
    expect(listing.entries.find((entry) => entry.name === "intro.MP4")).toMatchObject({
      path: join(videos, "intro.MP4"),
      sizeBytes: 10,
    });

    const inner = await new FileBrowser([videos]).list(join(videos, "Lesson 2"));
    expect(inner.parent).toBe(videos);
  });

  it("refuses folders outside the import folders, however they are written", async () => {
    const browser = new FileBrowser([videos]);
    for (const path of [
      workspace,
      join(workspace, "private"),
      join(videos, "..", "private"),
      join(videos, "linked-folder"),
    ]) {
      expect((await refusal(browser.list(path))).status, path).toBe(403);
    }
    expect((await refusal(browser.list("Videos"))).status).toBe(400);
    expect((await refusal(browser.list(`${videos}\0`))).status).toBe(400);
    expect((await refusal(browser.list(join(videos, "missing")))).status).toBe(404);
  });

  it("guesses media kinds from extensions", () => {
    expect(mediaKindOf("a.webm")).toBe("video");
    expect(mediaKindOf("b.FLAC")).toBe("audio");
    expect(mediaKindOf("c.jpeg")).toBe("image");
    expect(mediaKindOf("d.pdf")).toBe("slides");
    expect(mediaKindOf("e.docx")).toBeNull();
  });
});
