import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  CONTRACT_SCHEMA_VERSION,
  ImportAssetsResponseV1Schema,
  LoudnessV1Schema,
} from "@opencut/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

// The editor's own levelling, so this checks the whole chain.
import { levellingGain } from "../../../editor-web/src/audio/levelling.js";
import type { LocalServiceHandle } from "../server.js";
import { startProjectService } from "../projects/project-api.js";
import { parseLoudnessSummary } from "./loudness-service.js";

const run = promisify(execFile);
const ffmpeg = await run("ffmpeg", ["-hide_banner", "-version"]).then(
  () => true,
  () => false,
);

describe("loudness summary", () => {
  it("reads integrated loudness and true peak, and treats near-silence as silent", () => {
    const log = `[Parsed_ebur128_0 @ 0x1] t: 2.9 M: -17.0\n[Parsed_ebur128_0 @ 0x1] Summary:\n\n  Integrated loudness:\n    I:         -17.9 LUFS\n    Threshold: -27.9 LUFS\n\n  True peak:\n    Peak:       -3.6 dBFS\n`;
    expect(parseLoudnessSummary(log)).toEqual({ integratedLufs: -17.9, truePeakDb: -3.6 });
    expect(
      parseLoudnessSummary("Summary:\n    I:         -70.0 LUFS\n    Peak:       -inf dBFS\n"),
    ).toEqual({ integratedLufs: null, truePeakDb: null });
  });
});

let root: string;
let service: LocalServiceHandle;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "opencut-loudness-"));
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

const auth = () => ({ Authorization: `Bearer ${service.sessionToken}` });
const post = (path: string, body: unknown, key?: string) =>
  fetch(`${service.origin}${path}`, {
    method: "POST",
    headers: {
      ...auth(),
      "Content-Type": "application/json",
      ...(key === undefined ? {} : { "Idempotency-Key": key }),
    },
    body: JSON.stringify(body),
  });

async function lufsOf(file: string, gain = 1): Promise<number> {
  const { stderr } = await run("ffmpeg", [
    "-hide_banner",
    "-nostats",
    "-i",
    file,
    "-af",
    `volume=${gain.toFixed(4)},ebur128=peak=true`,
    "-f",
    "null",
    "-",
  ]);
  const value = parseLoudnessSummary(stderr).integratedLufs;
  if (value === null) throw new Error("silent");
  return value;
}

describe.skipIf(!ffmpeg)("loudness levelling with real FFmpeg", () => {
  it("measures a quiet and a loud recording, and levelling brings both to about -16 LUFS", async () => {
    const make = async (name: string, amplitude: number) => {
      const path = join(root, "media", `${name}.wav`);
      // Speech-like: a tone that comes and goes, at the given level.
      await run("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        `aevalsrc='${String(amplitude)}*sin(2*PI*300*t)*(0.6+0.4*sin(2*PI*2*t))':s=48000:d=6`,
        path,
      ]);
      return path;
    };
    const quiet = await make("quiet", 0.15);
    const loud = await make("loud", 0.5);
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
            sourceUris: [pathToFileURL(quiet).href, pathToFileURL(loud).href],
            idempotencyKey: "import",
          },
          "import",
        )
      ).json(),
    );
    const ids = imported.accepted.map((item) => item.asset.id);

    for (const [index, file] of [quiet, loud].entries()) {
      const response = await post(`/api/projects/${projectId}/loudness`, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        assetId: ids[index],
        sourceStartUs: 0,
        sourceDurationUs: 6_000_000,
      });
      expect(response.status).toBe(200);
      const loudness = LoudnessV1Schema.parse(await response.json());
      const levelled = levellingGain(loudness);
      expect(levelled?.limitedBy).toBe("target");
      // The quiet one is raised and the loud one lowered.
      expect(index === 0 ? levelled!.gain > 1 : levelled!.gain < 1).toBe(true);
      // Played at the levelled volume, each lands within 1 LU of the target.
      expect(Math.abs((await lufsOf(file, levelled!.gain)) + 16)).toBeLessThan(1);
    }
    // Too quiet to reach the target within 400%: levelling says so.
    const faint = await make("faint", 0.01);
    const tooQuiet = levellingGain({ integratedLufs: await lufsOf(faint), truePeakDb: -40 });
    expect(tooQuiet).toEqual({ gain: 4, limitedBy: "maximum" });
    // Measuring writes nothing that stays.
    expect(await readdir(join(root, "data", "projects", projectId, "temporary"))).toEqual([]);
  }, 60_000);
});
