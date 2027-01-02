import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  CONTRACT_SCHEMA_VERSION,
  ImportAssetsResponseV1Schema,
  PrivacyScanResponseV1Schema,
} from "@opencut/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LocalServiceHandle } from "../server.js";
import { startProjectService } from "../projects/project-api.js";
import { textPicture } from "./test-pictures.js";

/*
 * A 6 s screen recording (1280x720, so the scan enlarges it): a page where an
 * API key and an email are on screen from 2 s to 4 s, and lesson text all along. The real
 * FFmpeg and Tesseract read it.
 */

const run = promisify(execFile);
const ffmpeg = await run("ffmpeg", ["-hide_banner", "-version"]).then(
  () => true,
  () => false,
);

let root: string;
let service: LocalServiceHandle;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "opencut-privacy-"));
  await mkdir(join(root, "media"));
  ({ handle: service } = await startProjectService(
    { dataRoot: join(root, "data") },
    { assetImport: { mediaRoots: [join(root, "media")] } },
  ));
});

afterEach(async () => {
  await service.close();
  await rm(root, { recursive: true, force: true });
});

function post(path: string, body: unknown, key?: string) {
  return fetch(`${service.origin}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${service.sessionToken}`,
      "Content-Type": "application/json",
      ...(key === undefined ? {} : { "Idempotency-Key": key }),
    },
    body: JSON.stringify(body),
  });
}

describe.skipIf(!ffmpeg)("finding private information on screen", () => {
  it("finds the key and the email while they are shown, and where", async () => {
    const video = join(root, "media", "screen.mp4");
    const plain = join(root, "plain.png");
    const secrets = join(root, "secrets.png");
    const lesson = { text: "Fractions lesson notes and halves", x: 40, y: 80, size: 24 };
    const size = { width: 1280, height: 720 };
    await textPicture(plain, size, "#1e1f29", [lesson]);
    await textPicture(secrets, size, "#1e1f29", [
      lesson,
      {
        text: "OPENAI_API_KEY=sk-proj-Ab3dEf9GhIjKlMnOpQrStUv",
        x: 40,
        y: 300,
        size: 24,
        mono: true,
      },
      { text: "Signed in as maria.lopez@hillschool.org", x: 40, y: 400, size: 24 },
    ]);
    // The plain page, with the secrets over it from 2 s to 4 s.
    await run("ffmpeg", [
      ...[
        "-hide_banner",
        "-loglevel",
        "error",
        "-loop",
        "1",
        "-framerate",
        "30",
        "-t",
        "6",
        "-i",
        plain,
      ],
      ...["-loop", "1", "-framerate", "30", "-t", "6", "-i", secrets],
      ...["-filter_complex", "[0][1]overlay=enable='between(t,2,4)'"],
      ...["-c:v", "libx264", "-pix_fmt", "yuv420p", "-t", "6", video],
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
    const assetId = imported.accepted[0]!.asset.id;

    const response = await post(`/api/projects/${projectId}/privacy-scan`, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      assetId,
      sourceStartUs: 0,
      sourceDurationUs: 6_000_000,
    });
    expect(response.status).toBe(200);
    const result = PrivacyScanResponseV1Schema.parse(await response.json());
    // Frames at 0 s, 2 s (the secrets appear) and 4 s (they go); the others are the same.
    expect(result.framesRead).toBeLessThanOrEqual(4);
    expect(result.findings.map((item) => [item.kind, item.startUs, item.endUs])).toEqual([
      ["api_key", 1_000_000, 4_000_000],
      ["email", 1_000_000, 4_000_000],
    ]);
    const [key, email] = result.findings;
    expect(key!.preview).toMatch(/^sk-p…/);
    // The key starts 15 characters into its line (after "OPENAI_API_KEY="), at 40 px, and
    // is 23 to 24 px high at y = 300 of 720 (about 0.2 and 0.42, less a small margin).
    expect(key!.region.x).toBeGreaterThan(0.18);
    expect(key!.region.x).toBeLessThan(0.27);
    expect(key!.region.y).toBeGreaterThan(0.39);
    expect(key!.region.y).toBeLessThan(0.42);
    expect(key!.region.y + key!.region.height).toBeGreaterThan(0.45);
    expect(key!.region.x + key!.region.width).toBeGreaterThan(0.55);
    expect(email!.region.y).toBeGreaterThan(0.53);
    expect(email!.region.y).toBeLessThan(0.56);
    // Nothing is left behind.
    const temporary = join(root, "data", "projects", projectId, "temporary");
    expect((await readdir(temporary)).filter((name) => name.startsWith("privacy-"))).toEqual([]);

    // A picture cannot be scanned; an unknown file is not found.
    const missing = await post(`/api/projects/${projectId}/privacy-scan`, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      assetId: "nope",
      sourceStartUs: 0,
      sourceDurationUs: 1_000_000,
    });
    expect(missing.status).toBe(404);
  }, 120_000);
});
