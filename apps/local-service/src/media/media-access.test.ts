import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  CONTRACT_SCHEMA_VERSION,
  ImportAssetsResponseV1Schema,
  MediaUrlResponseV1Schema,
  type SourceAssetV1,
} from "@opencut/contracts";
import { createMediaProcessAdapters } from "@opencut/media-process";
import { getStoragePaths } from "@opencut/project-store/paths";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createFakeSpawn } from "../../../../packages/media-process/src/testing/fake-spawn.js";
import { ServiceError } from "../errors.js";
import { startProjectService } from "../projects/project-api.js";
import type { LocalServiceHandle } from "../server.js";
import { MEDIA_ERROR_CODES, MediaAccess, mediaMimeType, parseRange } from "./media-access.js";

let workspace: string;
let mediaRoot: string;
let dataRoot: string;
const BYTES = "0123456789abcdefghij";

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-media-access-")));
  mediaRoot = join(workspace, "media");
  dataRoot = join(workspace, "data");
  await mkdir(mediaRoot, { recursive: true });
  await mkdir(dataRoot, { recursive: true });
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function asset(overrides: Partial<SourceAssetV1> = {}): SourceAssetV1 {
  return {
    id: "asset-1",
    kind: "video",
    sourceUri: pathToFileURL(join(mediaRoot, "lesson.mp4")).href,
    fingerprint: "sha256:x",
    probe: { format: "mp4", durationUs: 1, sizeBytes: 20, streams: [] },
    proxy: null,
    availability: "available",
    ...overrides,
  };
}

function access(
  assets: Record<string, SourceAssetV1>,
  clock = { ms: Date.parse("2025-01-01T00:00:00Z") },
  thumbnails: Record<string, string> = {},
  waveforms: Record<string, string> = {},
) {
  return new MediaAccess({
    storagePaths: getStoragePaths(dataRoot),
    mediaRoots: [mediaRoot],
    loadDerived: (projectId, assetId, kind) =>
      projectId === "project-1"
        ? (kind === "thumbnail" ? thumbnails : waveforms)[assetId]
        : undefined,
    loadAsset: (projectId, assetId) => (projectId === "project-1" ? assets[assetId] : undefined),
    now: () => new Date(clock.ms),
    ttlMs: 60_000,
  });
}

function tokenOf(url: string): string {
  return url.slice("/api/media/".length);
}

async function rejection(promise: Promise<unknown>): Promise<ServiceError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ServiceError) return error;
    throw error;
  }
  throw new Error("Expected a rejection");
}

describe("parseRange", () => {
  it("parses single byte ranges and rejects unsatisfiable ones", () => {
    expect(parseRange(undefined, 20)).toBeNull();
    expect(parseRange("bytes=5-9", 20)).toEqual({ start: 5, end: 9 });
    expect(parseRange("bytes=15-", 20)).toEqual({ start: 15, end: 19 });
    expect(parseRange("bytes=-4", 20)).toEqual({ start: 16, end: 19 });
    expect(parseRange("bytes=10-99", 20)).toEqual({ start: 10, end: 19 });
    expect(parseRange("bytes=0-1,5-6", 20)).toBeNull();
    expect(() => parseRange("bytes=20-", 20)).toThrow(ServiceError);
    expect(() => parseRange("bytes=9-5", 20)).toThrow(ServiceError);
  });

  it("maps extensions to media types", () => {
    expect(mediaMimeType("/a/B.MP4")).toBe("video/mp4");
    expect(mediaMimeType("/a/b.wav")).toBe("audio/wav");
    expect(mediaMimeType("/a/b.exe")).toBe("application/octet-stream");
  });
});

describe("MediaAccess", () => {
  it("serves the linked source file and byte ranges", async () => {
    await writeFile(join(mediaRoot, "lesson.mp4"), BYTES);
    const media = access({ "asset-1": asset() });
    const link = media.issueLink("project-1", "asset-1");
    expect(link).toMatchObject({
      source: "source",
      mimeType: "video/mp4",
      expiresAt: "2025-01-01T00:01:00.000Z",
    });

    const whole = await media.open(tokenOf(link.url), undefined, false);
    expect(whole.status).toBe(200);
    expect(whole.headers).toMatchObject({ "Content-Length": "20", "Accept-Ranges": "bytes" });
    const part = await media.open(tokenOf(link.url), "bytes=10-13", false);
    expect([part.status, part.headers["Content-Range"]]).toEqual([206, "bytes 10-13/20"]);
    const chunks: Buffer[] = [];
    for await (const chunk of part.stream ?? []) chunks.push(chunk as Buffer);
    expect(Buffer.concat(chunks).toString()).toBe("abcd");
    expect((await media.open(tokenOf(link.url), undefined, true)).stream).toBeNull();
    whole.stream?.destroy();
  });

  it("prefers a ready proxy inside the project proxy directory", async () => {
    const proxyRoot = join(dataRoot, "projects", "project-1", "proxies");
    await mkdir(proxyRoot, { recursive: true });
    await writeFile(join(proxyRoot, "asset-1.mp4"), "proxy");
    const proxy = {
      uri: pathToFileURL(join(proxyRoot, "asset-1.mp4")).href,
      width: 1280,
      height: 720,
      codec: "h264",
      status: "ready" as const,
    };
    const media = access({ "asset-1": asset({ proxy }) });
    const link = media.issueLink("project-1", "asset-1");
    expect(link.source).toBe("proxy");
    expect((await media.open(tokenOf(link.url), undefined, false)).headers["Content-Length"]).toBe(
      "5",
    );
  });

  it("serves a generated thumbnail only from the project proxy directory", async () => {
    const proxyRoot = join(dataRoot, "projects", "project-1", "proxies");
    await mkdir(proxyRoot, { recursive: true });
    await writeFile(join(proxyRoot, "asset-1.jpg"), "jpeg!");
    await writeFile(join(mediaRoot, "outside.jpg"), "nope");
    const clock = { ms: Date.parse("2025-01-01T00:00:00Z") };
    const media = access({ "asset-1": asset(), "asset-2": asset({ id: "asset-2" }) }, clock, {
      "asset-1": pathToFileURL(join(proxyRoot, "asset-1.jpg")).href,
      // A thumbnail record pointing outside the proxy folder is never served.
      "asset-2": pathToFileURL(join(mediaRoot, "outside.jpg")).href,
    });

    const link = media.issueDerivedLink("project-1", "asset-1", "thumbnail");
    expect(link.url.startsWith("/api/media/")).toBe(true);
    const file = await media.open(tokenOf(link.url), undefined, false);
    expect(file.headers["Content-Type"]).toBe("image/jpeg");
    expect(file.headers["Content-Length"]).toBe("5");

    const outside = media.issueDerivedLink("project-1", "asset-2", "thumbnail");
    expect((await rejection(media.open(tokenOf(outside.url), undefined, false))).code).toBe(
      MEDIA_ERROR_CODES.unavailable,
    );
    // No thumbnail yet, or an unknown asset.
    const none = access({ "asset-1": asset() }, clock);
    expect(() => none.issueDerivedLink("project-1", "asset-1", "thumbnail")).toThrow(ServiceError);
    expect(() => media.issueDerivedLink("project-1", "asset-9", "thumbnail")).toThrow(ServiceError);
    // A thumbnail link cannot be turned into a link to the source file.
    const [payload] = tokenOf(link.url).split(".");
    const decoded = JSON.parse(Buffer.from(payload ?? "", "base64url").toString("utf8")) as {
      k: string;
    };
    expect(decoded.k).toBe("thumbnail");
    // A thumbnail is not a waveform: the waveform link needs its own job output.
    expect(() => media.issueDerivedLink("project-1", "asset-1", "waveform")).toThrow(ServiceError);
    clock.ms += 60_000;
    expect((await rejection(media.open(tokenOf(link.url), undefined, false))).code).toBe(
      MEDIA_ERROR_CODES.linkExpired,
    );
  });

  it("serves waveform peaks as JSON from the project proxy directory", async () => {
    const proxyRoot = join(dataRoot, "projects", "project-1", "proxies");
    await mkdir(proxyRoot, { recursive: true });
    await writeFile(join(proxyRoot, "asset-1.peaks.json"), '{"version":2}');
    const media = access(
      { "asset-1": asset() },
      undefined,
      {},
      {
        "asset-1": pathToFileURL(join(proxyRoot, "asset-1.peaks.json")).href,
      },
    );
    const link = media.issueDerivedLink("project-1", "asset-1", "waveform");
    const file = await media.open(tokenOf(link.url), undefined, false);
    expect(file.headers["Content-Type"]).toBe("application/json");
    expect(file.headers["Content-Length"]).toBe("13");
  });

  it("rejects tampered, foreign, and expired links", async () => {
    await writeFile(join(mediaRoot, "lesson.mp4"), BYTES);
    const clock = { ms: Date.parse("2025-01-01T00:00:00Z") };
    const media = access({ "asset-1": asset() }, clock);
    const token = tokenOf(media.issueLink("project-1", "asset-1").url);
    const [payload, signature] = token.split(".");
    const forged = Buffer.from(
      JSON.stringify({ v: 1, p: "project-1", a: "asset-2", k: "source", e: 9e15 }),
    ).toString("base64url");

    for (const bad of [
      `${forged}.${signature ?? ""}`,
      `${payload ?? ""}.AAAA`,
      "nope",
      `${payload ?? ""}`,
    ]) {
      expect((await rejection(media.open(bad, undefined, false))).code).toBe(
        MEDIA_ERROR_CODES.linkInvalid,
      );
    }
    // Another service launch has another key.
    const other = access({ "asset-1": asset() }, clock);
    expect((await rejection(other.open(token, undefined, false))).code).toBe(
      MEDIA_ERROR_CODES.linkInvalid,
    );

    clock.ms += 60_000;
    expect((await rejection(media.open(token, undefined, false))).code).toBe(
      MEDIA_ERROR_CODES.linkExpired,
    );
  });

  it("refuses files outside the media roots, missing files, and missing assets", async () => {
    const outside = join(workspace, "secret.mp4");
    await writeFile(outside, "secret");
    await symlink(outside, join(mediaRoot, "escape.mp4"));
    const assets = {
      "asset-1": asset({ sourceUri: pathToFileURL(outside).href }),
      "asset-2": asset({
        id: "asset-2",
        sourceUri: pathToFileURL(join(mediaRoot, "escape.mp4")).href,
      }),
      "asset-3": asset({
        id: "asset-3",
        sourceUri: pathToFileURL(join(mediaRoot, "gone.mp4")).href,
      }),
      "asset-4": asset({ id: "asset-4", availability: "missing" }),
    };
    const media = access(assets);
    for (const id of ["asset-1", "asset-2", "asset-3", "asset-4"]) {
      const token = tokenOf(media.issueLink("project-1", id).url);
      const error = await rejection(media.open(token, undefined, false));
      expect([id, error.status, error.code]).toEqual([id, 404, MEDIA_ERROR_CODES.unavailable]);
      expect(error.message).not.toContain(workspace);
    }
    expect(() => media.issueLink("project-1", "nope")).toThrow(ServiceError);
  });
});

describe("media routes over HTTP", () => {
  let handle: LocalServiceHandle | undefined;
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
  });

  it("issues a link with the session token and streams ranges without it", async () => {
    const bin = join(workspace, "bin");
    await mkdir(bin);
    const ffprobePath = join(bin, process.platform === "win32" ? "ffprobe.exe" : "ffprobe");
    await writeFile(ffprobePath, "");
    await chmod(ffprobePath, 0o755);
    const fake = createFakeSpawn((child) => {
      child.stdout.write(
        JSON.stringify({
          streams: [
            {
              index: 0,
              codec_type: "audio",
              codec_name: "pcm_s16le",
              sample_rate: "8000",
              channels: 1,
              duration: "1.0",
            },
          ],
          format: { format_name: "wav", duration: "1.0" },
        }),
      );
      void child.exit(0);
    });
    const started = await startProjectService(
      { dataRoot },
      {
        assetImport: {
          media: createMediaProcessAdapters({
            ffprobePath,
            ffmpegPath: ffprobePath,
            environment: { PATH: bin },
            spawn: fake.spawn,
          }),
          mediaRoots: [mediaRoot],
        },
      },
    );
    handle = started.handle;
    const auth = {
      Authorization: `Bearer ${handle.sessionToken}`,
      "Content-Type": "application/json",
    };
    const created = (await (
      await fetch(`${handle.origin}/api/projects`, {
        method: "POST",
        headers: { ...auth, "Idempotency-Key": "create" },
        body: JSON.stringify({
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          name: "Lesson",
          autosaveInactivityMs: 60_000,
        }),
      })
    ).json()) as { snapshot: { projectId: string } };
    const projectId = created.snapshot.projectId;
    await writeFile(join(mediaRoot, "voice.wav"), BYTES);
    const imported = ImportAssetsResponseV1Schema.parse(
      await (
        await fetch(`${handle.origin}/api/projects/${projectId}/assets`, {
          method: "POST",
          headers: { ...auth, "Idempotency-Key": "import" },
          body: JSON.stringify({
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            sourceUris: [join(mediaRoot, "voice.wav")],
            idempotencyKey: "import",
          }),
        })
      ).json(),
    );
    const assetId = imported.accepted[0]?.asset.id ?? "";
    const linkPath = `/api/projects/${projectId}/assets/${assetId}/media-url`;

    expect((await fetch(`${handle.origin}${linkPath}`)).status).toBe(401);
    const link = MediaUrlResponseV1Schema.parse(
      await (await fetch(`${handle.origin}${linkPath}`, { headers: auth })).json(),
    );
    expect(link).toMatchObject({ source: "source", mimeType: "audio/wav" });

    const ranged = await fetch(`${handle.origin}${link.url}`, { headers: { Range: "bytes=2-5" } });
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("content-range")).toBe("bytes 2-5/20");
    expect(ranged.headers.get("content-type")).toBe("audio/wav");
    expect(ranged.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await ranged.text()).toBe("2345");

    const head = await fetch(`${handle.origin}${link.url}`, { method: "HEAD" });
    expect([head.status, head.headers.get("content-length")]).toEqual([200, "20"]);
    expect(
      (await fetch(`${handle.origin}${link.url}`, { headers: { Range: "bytes=50-" } })).status,
    ).toBe(416);
    // Links are read-only.
    expect((await fetch(`${handle.origin}${link.url}`, { method: "POST" })).status).toBe(405);
    // A foreign origin is refused even with a valid link.
    expect(
      (await fetch(`${handle.origin}${link.url}`, { headers: { Origin: "https://evil.example" } }))
        .status,
    ).toBe(403);
  });
});
