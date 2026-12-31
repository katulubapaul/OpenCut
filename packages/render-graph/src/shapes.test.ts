import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { describe, expect, it } from "vitest";

import { compileRenderGraph } from "./compile.js";
import { RENDER_GRAPH_ISSUE_CODES as CODES, RenderGraphError } from "./errors.js";
import { buildFfmpegPlan } from "./ffmpeg-plan.js";
import { EXPORT_PRESETS, type ExportPresetId } from "./presets.js";

const run = promisify(execFile);

/** A 1 s 1280x720 white video on a version of the given shape. */
function project(uri: string, aspectRatio: "1:1" | "4:5" | "16:9"): ProjectSnapshotV1 {
  const builder = new ProjectBuilder(`shape-${aspectRatio}`);
  const probe = MEDIA_FIXTURES.youtubeImage.expectedProbe;
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "clip",
    kind: "video",
    sourceUri: uri,
    probe: {
      ...probe,
      durationUs: 1_000_000,
      streams: [
        { ...probe.streams[0]!, width: 1280, height: 720, frameRate: 30, durationUs: 1_000_000 },
      ],
    },
  } as Partial<SourceAssetV1>);
  builder.withTrack("video", { id: "v" });
  builder.withClip("v", "clip", {
    id: "shot",
    timelineDurationUs: 1_000_000,
    sourceDurationUs: 1_000_000,
  });
  const snapshot = builder.build() as ProjectSnapshotV1;
  const variant = snapshot.variants[snapshot.activeVariantId]!;
  return {
    ...snapshot,
    variants: {
      [variant.id]: {
        ...variant,
        aspectRatio: aspectRatio,
        safeZonePreset: aspectRatio === "16:9" ? "youtube" : "instagram",
      },
    },
  };
}

function compile(
  snapshot: ProjectSnapshotV1,
  preset: ExportPresetId,
  outputPath = "/renders/out.mp4",
) {
  return compileRenderGraph(snapshot, {
    preset: {
      ...EXPORT_PRESETS[preset],
      video: { ...EXPORT_PRESETS[preset].video, speed: "ultrafast" },
    },
    outputPath,
    renderRoot: outputPath.slice(0, outputPath.lastIndexOf("/")),
  });
}

describe("square and portrait exports", () => {
  it("need a version of the same shape", () => {
    try {
      compile(project("file:///m.mp4", "16:9"), "instagram_square");
      expect.unreachable();
    } catch (error) {
      expect((error as RenderGraphError).issues.map((issue) => issue.code)).toEqual([
        CODES.aspectMismatch,
      ]);
    }
  });
});

const ffmpeg = await run("ffmpeg", ["-hide_banner", "-version"]).then(
  () => true,
  () => false,
);

describe.skipIf(!ffmpeg)("square and portrait with real FFmpeg", () => {
  it("export 1080x1080 and 1080x1350 with a 16:9 video fitted inside, bars above and below", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencut-shapes-"));
    try {
      const source = join(root, "white.mp4");
      await run("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=white:s=1280x720:d=1:r=30",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        source,
      ]);
      for (const [preset, ratio, height] of [
        ["instagram_square", "1:1", 1080],
        ["instagram_portrait", "4:5", 1350],
      ] as const) {
        const output = join(root, `${preset}.mp4`);
        const plan = buildFfmpegPlan(
          compile(project(pathToFileURL(source).href, ratio), preset, output),
          {
            scriptPath: (index) => join(root, `c-${String(index)}.ass`),
          },
        );
        await run("ffmpeg", [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          ...plan.inputs.flatMap((input) => [...input.options, "-i", input.path]),
          "-filter_complex",
          plan.filterComplex,
          ...plan.outputOptions,
          plan.outputPath,
        ]);
        const { stdout: size } = await run("ffprobe", [
          "-v",
          "error",
          "-select_streams",
          "v:0",
          "-show_entries",
          "stream=width,height",
          "-of",
          "csv=p=0",
          output,
        ]);
        expect(size.trim()).toBe(`1080,${String(height)}`);
        // The middle column, top to bottom: white rows are the picture.
        const { stdout } = await run(
          "ffmpeg",
          [
            "-hide_banner",
            "-loglevel",
            "error",
            "-ss",
            "0.5",
            "-i",
            output,
            "-frames:v",
            "1",
            "-vf",
            "crop=1:ih:540:0,format=gray",
            "-f",
            "rawvideo",
            "-",
          ],
          { encoding: "buffer" },
        );
        const white = [...stdout].filter((value) => value > 128).length;
        // 1080 wide at 16:9 is 607.5 rows tall, centred.
        expect(Math.abs(white - 607.5)).toBeLessThan(4);
        expect(stdout[10]).toBeLessThan(30);
        expect(stdout[Math.floor(height / 2)]).toBeGreaterThan(220);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});
