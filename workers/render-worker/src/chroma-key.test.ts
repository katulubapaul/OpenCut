import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  applyChromaKey,
  chromaKeyCoefficients,
  DEFAULT_CHROMA_KEY,
  type ClipV1,
  type ProjectSnapshotV1,
  type SourceAssetV1,
} from "@opencut/contracts";
import { createMediaProcessAdapters, resolveMediaExecutable } from "@opencut/media-process";
import { compileRenderGraph, EXPORT_PRESETS, type ExportPreset } from "@opencut/render-graph";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runRenderJob } from "./job-runner.js";
import { RenderWorkerJobSchema } from "./protocol.js";

/*
 * Green screen in the export: a picture of coloured blocks (the backdrop green, its
 * shadow and highlight, skin, a shirt, a green glow, a soft edge) over a blue backdrop.
 * Each block of the exported video has the colour the formulas in chroma-key.ts give,
 * mixed over the blue by its alpha.
 */

const S = 1_000_000;
const W = 640;
const H = 360;
const BLOCK = 80;
const run = promisify(execFile);
const ffmpegAvailable = await resolveMediaExecutable("ffmpeg").then(
  () => true,
  () => false,
);

const BLOCKS: readonly (readonly [number, number, number])[] = [
  [0x00, 0xb1, 0x40], // the key colour
  [0x10, 0x88, 0x38], // the backdrop in shadow
  [0x40, 0xd8, 0x70], // the backdrop in light
  [0xe0, 0xb0, 0x90], // skin
  [0x20, 0x40, 0xa0], // a blue shirt
  [0x90, 0xc0, 0x80], // skin with green glow
  [0x40, 0xa0, 0x58], // the soft edge
  [0xff, 0xff, 0xff], // white
];
const BACKDROP: readonly [number, number, number] = [0x20, 0x30, 0xc0];

let workspace: string;

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-key-")));
  await mkdir(join(workspace, "media"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

const hex = (rgb: readonly number[]) => rgb.map((v) => v.toString(16).padStart(2, "0")).join("");

function picture(id: string, uri: string): Partial<SourceAssetV1> {
  return {
    id,
    kind: "image",
    sourceUri: uri,
    probe: {
      format: "png_pipe",
      durationUs: 5 * S,
      sizeBytes: 1,
      streams: [
        {
          index: 0,
          kind: "video",
          codec: "png",
          durationUs: 5 * S,
          width: W,
          height: H,
          frameRate: null,
          sampleRate: null,
          channels: null,
        },
      ],
    },
  };
}

describe.skipIf(!ffmpegAvailable)("green screen in the export", () => {
  it("removes the backdrop and its glow as the formulas say, quickly", async () => {
    const ffmpeg = await resolveMediaExecutable("ffmpeg");
    const blocks = join(workspace, "media", "blocks.png");
    const backdrop = join(workspace, "media", "backdrop.png");
    const draw = BLOCKS.map(
      (rgb, index) =>
        `drawbox=x=${String((index % 4) * 160)}:y=${String(Math.floor(index / 4) * 180)}:w=160:h=180:c=0x${hex(rgb)}:t=fill`,
    ).join(",");
    await run(ffmpeg, [
      ...["-hide_banner", "-loglevel", "error", "-f", "lavfi"],
      ...["-i", `color=c=black:s=${String(W)}x${String(H)},${draw}`, "-frames:v", "1", blocks],
    ]);
    await run(ffmpeg, [
      ...["-hide_banner", "-loglevel", "error", "-f", "lavfi"],
      ...[
        "-i",
        `color=c=0x${hex(BACKDROP)}:s=${String(W)}x${String(H)}`,
        "-frames:v",
        "1",
        backdrop,
      ],
    ]);
    const builder = new ProjectBuilder("key");
    builder.withAsset(
      MEDIA_FIXTURES.youtubeImage,
      picture("backdrop", pathToFileURL(backdrop).href),
    );
    builder.withAsset(MEDIA_FIXTURES.youtubeImage, picture("person", pathToFileURL(blocks).href));
    builder.withTrack("video", { id: "bg", order: 0 });
    builder.withTrack("video", { id: "fg", order: 1 });
    const still = (id: string, assetId: string, extra: Partial<ClipV1> = {}) =>
      builder.withClip(id === "b" ? "bg" : "fg", assetId, {
        id,
        timelineStartUs: 0,
        timelineDurationUs: 2 * S,
        sourceStartUs: 0,
        sourceDurationUs: 2 * S,
        gain: null,
        ...extra,
      });
    still("b", "backdrop");
    still("p", "person", { chromaKey: DEFAULT_CHROMA_KEY });
    const snapshot = builder.build() as ProjectSnapshotV1;

    const projectRoot = join(workspace, "projects", "p1");
    const dirs = {
      projectRoot,
      temporaryRoot: join(projectRoot, "temporary"),
      renderOutputRoot: join(projectRoot, "renders"),
    };
    const preset: ExportPreset = {
      ...EXPORT_PRESETS.youtube,
      width: W,
      height: H,
      video: { ...EXPORT_PRESETS.youtube.video, speed: "ultrafast", crf: 4 },
    };
    const graph = compileRenderGraph(snapshot, {
      preset,
      outputPath: join(dirs.renderOutputRoot, "key.mp4"),
      renderRoot: dirs.renderOutputRoot,
    });
    const started = Date.now();
    const output = await runRenderJob(
      RenderWorkerJobSchema.parse({
        protocolVersion: 1,
        jobId: "key",
        projectId: "p1",
        graph: JSON.parse(JSON.stringify(graph)) as unknown,
        directories: dirs,
        mediaRoots: [join(workspace, "media")],
        workDirectory: join(dirs.temporaryRoot, "renders", "key"),
        timeoutMs: 120_000,
      }),
      { media: createMediaProcessAdapters() },
    );
    expect(Date.now() - started).toBeLessThan(30_000);
    const frame = (
      await run(
        ffmpeg,
        [
          ...["-hide_banner", "-loglevel", "error", "-ss", "1", "-i", output.path],
          ...["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        ],
        { encoding: "buffer", maxBuffer: 1 << 24 },
      )
    ).stdout;
    const coefficients = chromaKeyCoefficients(DEFAULT_CHROMA_KEY);
    const results = BLOCKS.map((rgb, index) => {
      const x = (index % 4) * 160 + BLOCK;
      const y = Math.floor(index / 4) * 180 + 90;
      const at = (y * W + x) * 3;
      const got = [frame[at]!, frame[at + 1]!, frame[at + 2]!];
      const keyed = applyChromaKey(coefficients, [rgb[0] / 255, rgb[1] / 255, rgb[2] / 255]);
      const want = keyed.rgb.map((value, channel) =>
        Math.round(255 * (value * keyed.alpha) + BACKDROP[channel]! * (1 - keyed.alpha)),
      );
      return { got, want, alpha: keyed.alpha };
    });
    // The backdrop shades are gone, skin and shirt and white are kept.
    expect(results.map((result) => Math.round(result.alpha * 100) / 100)).toEqual([
      0, 0, 0, 1, 1, 1, 0.43, 1,
    ]);
    expect(results[6]!.alpha).toBeGreaterThan(0.1);
    expect(results[6]!.alpha).toBeLessThan(0.9);
    for (const [index, result] of results.entries()) {
      for (let channel = 0; channel < 3; channel += 1) {
        // H.264 keeps colour at half resolution; inside a block that costs a few levels.
        expect(
          Math.abs(result.got[channel]! - result.want[channel]!),
          `block ${String(index)}`,
        ).toBeLessThan(6);
      }
    }
  }, 120_000);
});
