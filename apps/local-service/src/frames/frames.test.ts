import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { CONTRACT_SCHEMA_VERSION, ImportAssetsResponseV1Schema } from "@opencut/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LocalServiceHandle } from "../server.js";
import { startProjectService } from "../projects/project-api.js";

const run = promisify(execFile);
const ffmpeg = await run("ffmpeg", ["-hide_banner", "-version"]).then(
  () => true,
  () => false,
);

let root: string;
let service: LocalServiceHandle;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "opencut-frames-"));
  ({ handle: service } = await startProjectService(
    { dataRoot: join(root, "data") },
    // The import folder holds only the video; the projects live elsewhere.
    { assetImport: { mediaRoots: [join(root, "media")] } },
  ));
});

afterEach(async () => {
  await service.close();
  await rm(root, { recursive: true, force: true });
});

const auth = () => ({ Authorization: `Bearer ${service.sessionToken}` });

async function post(path: string, body: unknown, key?: string) {
  return fetch(`${service.origin}${path}`, {
    method: "POST",
    headers: {
      ...auth(),
      "Content-Type": "application/json",
      ...(key === undefined ? {} : { "Idempotency-Key": key }),
    },
    body: JSON.stringify(body),
  });
}

/** Mean brightness, 0 to 255, of a picture. */
async function brightness(file: string): Promise<number> {
  const { stdout } = await run(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      file,
      "-vf",
      "scale=8:8,format=gray",
      "-f",
      "rawvideo",
      "-",
    ],
    { encoding: "buffer" },
  );
  return [...stdout].reduce((sum, value) => sum + value, 0) / stdout.length;
}

describe.skipIf(!ffmpeg)("freeze frames", () => {
  it("saves the frame at the requested time as a picture in the project", async () => {
    // Grey that gets brighter each second: 0 s is dark, 3 s is bright.
    await mkdir(join(root, "media"));
    const video = join(root, "media", "ramp.mp4");
    await run("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=black:s=160x90:r=30:d=4,geq=lum='min(255,floor(T)*70+20)':cb=128:cr=128",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      video,
    ]);
    const created = await post(
      "/api/projects",
      { schemaVersion: CONTRACT_SCHEMA_VERSION, name: "Lesson", autosaveInactivityMs: 2_000 },
      "create",
    );
    const projectId = ((await created.json()) as { snapshot: { projectId: string } }).snapshot
      .projectId;
    const imported = ImportAssetsResponseV1Schema.parse(
      await (
        await post(
          `/api/projects/${projectId}/assets`,
          {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            sourceUris: [pathToFileURL(video).href],
            idempotencyKey: "import",
          },
          "import",
        )
      ).json(),
    );
    const videoId = imported.accepted[0]!.asset.id;

    const early = await post(`/api/projects/${projectId}/frames`, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      assetId: videoId,
      sourceTimeUs: 500_000,
    });
    expect(early.status).toBe(201);
    const late = await post(`/api/projects/${projectId}/frames`, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      assetId: videoId,
      sourceTimeUs: 3_500_000,
    });
    const [first, second] = await Promise.all(
      [early, late].map(
        async (response) =>
          ImportAssetsResponseV1Schema.parse(await response.json()).accepted[0]!.asset,
      ),
    );
    expect(first?.kind).toBe("image");
    expect(first?.probe.streams[0]).toMatchObject({ width: 160, height: 90 });
    // The early frame is dark and the late one bright, so each is the frame asked for.
    expect(await brightness(fileURLToPath(first!.sourceUri))).toBeLessThan(40);
    expect(await brightness(fileURLToPath(second!.sourceUri))).toBeGreaterThan(200);

    // The Preview can load the picture, though the projects folder is not an import folder.
    const link = await fetch(
      `${service.origin}/api/projects/${projectId}/assets/${first!.id}/media-url`,
      { headers: auth() },
    );
    expect(link.status).toBe(200);
    const { url } = (await link.json()) as { url: string };
    const picture = await fetch(new URL(url, service.origin));
    expect(picture.status).toBe(200);
    expect(picture.headers.get("content-type")).toBe("image/png");

    const projectRoot = join(root, "data", "projects", projectId);
    expect(await readdir(join(projectRoot, "frames"))).toHaveLength(2);
    expect(await readdir(join(projectRoot, "temporary"))).toEqual([]);
  }, 60_000);

  it("refuses assets that are not in the project", async () => {
    const created = await post(
      "/api/projects",
      { schemaVersion: CONTRACT_SCHEMA_VERSION, name: "Lesson", autosaveInactivityMs: 2_000 },
      "create",
    );
    const projectId = ((await created.json()) as { snapshot: { projectId: string } }).snapshot
      .projectId;
    const missing = await post(`/api/projects/${projectId}/frames`, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      assetId: "asset-nope",
      sourceTimeUs: 0,
    });
    expect(missing.status).toBe(404);
  });
});
