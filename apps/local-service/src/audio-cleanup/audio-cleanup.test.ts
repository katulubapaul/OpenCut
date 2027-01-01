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
import { escapeFilterValue } from "@opencut/render-graph";

import { cleanupFilters } from "./audio-cleanup-service.js";

const run = promisify(execFile);
const ffmpeg = await run("ffmpeg", ["-hide_banner", "-version"]).then(
  () => true,
  () => false,
);

let root: string;
let service: LocalServiceHandle;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "opencut-cleanup-"));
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

function post(path: string, body: unknown, key?: string) {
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

/** RMS level of a band of a file's sound, in dBFS (bandpass around `hz`, or everything). */
async function level(file: string, hz: number | null): Promise<number> {
  const band = hz === null ? "" : `bandpass=f=${String(hz)}:width_type=q:w=8,`;
  const { stderr } = await run("ffmpeg", [
    ...["-hide_banner", "-nostats", "-i", file, "-vn"],
    ...["-af", `${band}astats=measure_overall=RMS_level:measure_perchannel=none`],
    ...["-f", "null", "-"],
  ]);
  const match = /RMS level dB: (-?[\d.]+|-inf)/.exec(stderr);
  return match === null || match[1] === "-inf" ? -120 : Number(match[1]);
}

/** RMS level, in dBFS, of the sound in the pauses of the test tone (0.7 s to 0.95 s). */
async function pause(file: string): Promise<number> {
  const { stderr } = await run("ffmpeg", [
    ...["-hide_banner", "-nostats", "-i", file, "-vn"],
    ...["-af", "atrim=0.7:0.95,astats=measure_overall=RMS_level:measure_perchannel=none"],
    ...["-f", "null", "-"],
  ]);
  return Number(/RMS level dB: (-?[\d.]+)/.exec(stderr)?.[1] ?? "0");
}

describe("clean-up filters", () => {
  it("builds the chosen filters, noise first, always ending with a limiter", () => {
    expect(
      cleanupFilters(
        { noiseReduction: "medium", hum: "50", voiceClarity: true },
        "C:\\OpenCut\\cb.rnnn",
      ),
    ).toBe(
      [
        // The path is escaped for the filter graph, so Windows paths work.
        `arnndn=m=${escapeFilterValue("C:\\OpenCut\\cb.rnnn")}:mix=1`,
        "bandreject=f=50:width_type=q:w=30",
        "bandreject=f=100:width_type=q:w=30",
        "bandreject=f=150:width_type=q:w=30",
        "bandreject=f=200:width_type=q:w=30",
        "highpass=f=80:poles=2",
        "equalizer=f=300:width_type=o:w=1.2:g=-2.5",
        "equalizer=f=3200:width_type=o:w=1.5:g=3",
        "alimiter=limit=0.97:level=false",
      ].join(","),
    );
    expect(cleanupFilters({ noiseReduction: "off", hum: "60", voiceClarity: false })).toBe(
      "bandreject=f=60:width_type=q:w=30,bandreject=f=120:width_type=q:w=30,bandreject=f=180:width_type=q:w=30,bandreject=f=240:width_type=q:w=30,alimiter=limit=0.97:level=false",
    );
    // "Reduce a lot" runs the filter twice.
    expect(
      cleanupFilters({ noiseReduction: "strong", hum: "off", voiceClarity: false }, "/m"),
    ).toBe("arnndn=m=/m:mix=1,arnndn=m=/m:mix=1,alimiter=limit=0.97:level=false");
    expect(cleanupFilters({ noiseReduction: "light", hum: "off", voiceClarity: false }, "/m")).toBe(
      "arnndn=m=/m:mix=0.6,alimiter=limit=0.97:level=false",
    );
  });
});

describe.skipIf(!ffmpeg)("cleaning up sound", () => {
  async function project() {
    const created = await post(
      "/api/projects",
      { schemaVersion: CONTRACT_SCHEMA_VERSION, name: "Lesson", autosaveInactivityMs: 2_000 },
      "create",
    );
    return ((await created.json()) as { snapshot: { projectId: string } }).snapshot.projectId;
  }

  async function importFile(projectId: string, path: string) {
    const imported = ImportAssetsResponseV1Schema.parse(
      await (
        await post(
          `/api/projects/${projectId}/assets`,
          {
            schemaVersion: CONTRACT_SCHEMA_VERSION,
            sourceUris: [pathToFileURL(path).href],
            idempotencyKey: `import-${path}`,
          },
          `import-${path}`,
        )
      ).json(),
    );
    return imported.accepted[0]!.asset;
  }

  it("removes hum and noise from a video's sound, keeping its picture and length", async () => {
    await mkdir(join(root, "media"));
    const video = join(root, "media", "lecture.mp4");
    // A "voice" (a 1 kHz tone, on and off), mains hum at 50 Hz, and steady hiss.
    await run("ffmpeg", [
      ...["-hide_banner", "-loglevel", "error"],
      ...["-f", "lavfi", "-i", "testsrc2=s=320x180:r=30:d=4"],
      ...["-f", "lavfi", "-i", "sine=f=1000:d=4,volume='0.3*lt(mod(t,1),0.6)':eval=frame"],
      ...["-f", "lavfi", "-i", "sine=f=50:d=4,volume=0.2"],
      ...["-f", "lavfi", "-i", "anoisesrc=c=white:a=0.03:d=4:r=48000"],
      ...["-filter_complex", "[1][2][3]amix=inputs=3:normalize=0[a]"],
      ...["-map", "0:v", "-map", "[a]", "-c:v", "libx264", "-preset", "ultrafast"],
      ...["-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-shortest", video],
    ]);
    const projectId = await project();
    const original = await importFile(projectId, video);

    const response = await post(`/api/projects/${projectId}/audio-cleanup`, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      assetId: original.id,
      noiseReduction: "strong",
      hum: "50",
      voiceClarity: true,
    });
    expect(response.status).toBe(201);
    const result = ImportAssetsResponseV1Schema.parse(await response.json());
    const cleaned = result.accepted[0]!;
    expect(cleaned.asset.kind).toBe("video");
    expect(cleaned.displayName).toMatch(
      /^lecture \(cleaned, noise strong, hum 50 Hz, voice\) \w{4}\.mkv$/,
    );
    expect(Math.abs(cleaned.asset.probe.durationUs - original.probe.durationUs)).toBeLessThan(
      50_000,
    );
    expect(cleaned.asset.probe.streams.map((stream) => [stream.kind, stream.codec])).toEqual([
      ["video", "h264"],
      ["audio", "flac"],
    ]);

    const before = fileURLToPath(original.sourceUri);
    const after = fileURLToPath(cleaned.asset.sourceUri);
    // The picture is copied as it is: the same frames, bit for bit.
    const frames = async (file: string) =>
      (
        await run("ffmpeg", [
          "-hide_banner",
          "-loglevel",
          "error",
          "-i",
          file,
          "-map",
          "0:v",
          "-c",
          "copy",
          "-f",
          "md5",
          "-",
        ])
      ).stdout;
    expect(await frames(after)).toBe(await frames(before));
    // Hum down by more than 20 dB, and the hiss in the pauses by more than 6 dB. (The test
    // tone is not speech, so the speech model lowers it too; real speech is checked below.)
    expect((await level(before, 50)) - (await level(after, 50))).toBeGreaterThan(20);
    expect((await pause(before)) - (await pause(after))).toBeGreaterThan(6);

    const projectRoot = join(root, "data", "projects", projectId);
    expect(await readdir(join(projectRoot, "cleaned"))).toHaveLength(1);
    expect(await readdir(join(projectRoot, "temporary"))).toEqual([]);

    // The copy can be cleaned again (it lives in the project, not an import folder).
    const again = await post(`/api/projects/${projectId}/audio-cleanup`, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      assetId: cleaned.asset.id,
      noiseReduction: "light",
      hum: "off",
      voiceClarity: false,
    });
    expect(again.status).toBe(201);
    expect(ImportAssetsResponseV1Schema.parse(await again.json()).accepted[0]?.displayName).toMatch(
      /^lecture \(cleaned, noise light\) \w{4}\.mkv$/,
    );
  }, 120_000);

  it("cleans an audio file into FLAC, and refuses pictures, unknown files and no clean-up", async () => {
    await mkdir(join(root, "media"));
    const voice = join(root, "media", "voice.wav");
    const picture = join(root, "media", "slide.png");
    await run("ffmpeg", [
      ...["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "sine=f=300:d=2", voice],
    ]);
    await run("ffmpeg", [
      ...["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=c=blue:s=64x36"],
      ...["-frames:v", "1", picture],
    ]);
    const projectId = await project();
    const sound = await importFile(projectId, voice);
    const slide = await importFile(projectId, picture);
    const clean = (assetId: string, noiseReduction = "medium") =>
      post(`/api/projects/${projectId}/audio-cleanup`, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        assetId,
        noiseReduction,
        hum: "off",
        voiceClarity: false,
      });
    const cleaned = await clean(sound.id);
    expect(cleaned.status).toBe(201);
    const asset = ImportAssetsResponseV1Schema.parse(await cleaned.json()).accepted[0]!.asset;
    expect([asset.kind, asset.probe.streams[0]?.codec]).toEqual(["audio", "flac"]);
    expect((await clean(slide.id)).status).toBe(422);
    expect((await clean("nope")).status).toBe(404);
    expect((await clean(sound.id, "off")).status).toBe(400);
  }, 60_000);
});

/*
 * With real speech (whisper.cpp's samples/jfk.wav, set by OPENCUT_TEST_WHISPER_SPEECH)
 * under steady noise: the speech keeps its level while the noise is lowered. The noise is
 * seeded so every run is the same. Pink noise with seeds 3 and 5, and brown noise with
 * seed 3, made the model used before ("somnolent-hogwash") remove the voice too.
 */
const speech = process.env.OPENCUT_TEST_WHISPER_SPEECH ?? "";

describe.skipIf(!ffmpeg || speech === "")("cleaning up a noisy voice", () => {
  const rms = async (file: string, from: number, to: number) => {
    const { stderr } = await run("ffmpeg", [
      ...["-hide_banner", "-nostats", "-i", file],
      ...[
        "-af",
        `atrim=${String(from)}:${String(to)},astats=measure_overall=RMS_level:measure_perchannel=none`,
      ],
      ...["-f", "null", "-"],
    ]);
    const match = /RMS level dB: (-?[\d.]+)/.exec(stderr);
    if (match === null) throw new Error(`No level measured for ${file}`);
    return Number(match[1]);
  };

  it("lowers the noise in the pauses and keeps the voice, whatever the noise", async () => {
    await mkdir(join(root, "media"));
    const created = await post(
      "/api/projects",
      { schemaVersion: CONTRACT_SCHEMA_VERSION, name: "Lesson", autosaveInactivityMs: 2_000 },
      "create",
    );
    const projectId = ((await created.json()) as { snapshot: { projectId: string } }).snapshot
      .projectId;
    const noises = [
      ["pink", 1],
      ["pink", 3],
      ["pink", 5],
      ["brown", 3],
      ["white", 2],
    ] as const;
    for (const [colour, seed] of noises) {
      const noisy = join(root, "media", `noisy-${colour}-${String(seed)}.wav`);
      await run("ffmpeg", [
        ...["-hide_banner", "-loglevel", "error", "-i", speech],
        ...["-f", "lavfi", "-i", `anoisesrc=c=${colour}:a=0.05:d=11:r=48000:seed=${String(seed)}`],
        ...[
          "-filter_complex",
          "[0]aresample=48000[v];[v][1]amix=inputs=2:normalize=0:duration=first",
        ],
        noisy,
      ]);
      const imported = ImportAssetsResponseV1Schema.parse(
        await (
          await post(
            `/api/projects/${projectId}/assets`,
            {
              schemaVersion: CONTRACT_SCHEMA_VERSION,
              sourceUris: [pathToFileURL(noisy).href],
              idempotencyKey: `import-${noisy}`,
            },
            `import-${noisy}`,
          )
        ).json(),
      );
      for (const [noiseReduction, lowered] of [
        ["medium", 5],
        ["strong", 7],
      ] as const) {
        const response = await post(`/api/projects/${projectId}/audio-cleanup`, {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          assetId: imported.accepted[0]!.asset.id,
          noiseReduction,
          hum: "off",
          voiceClarity: false,
        });
        const cleaned = fileURLToPath(
          ImportAssetsResponseV1Schema.parse(await response.json()).accepted[0]!.asset.sourceUri,
        );
        const label = `${colour} noise ${String(seed)}, ${noiseReduction}`;
        // After "country." at 10.6 s there is only noise; from 4 s to 6 s there is speech.
        expect(
          (await rms(noisy, 10.65, 10.95)) - (await rms(cleaned, 10.65, 10.95)),
          label,
        ).toBeGreaterThan(lowered);
        expect(Math.abs((await rms(noisy, 4, 6)) - (await rms(cleaned, 4, 6))), label).toBeLessThan(
          1.5,
        );
      }
    }
  }, 120_000);
});
