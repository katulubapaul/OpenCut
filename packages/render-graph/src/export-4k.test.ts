import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { ClipV1, ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { describe, expect, it } from "vitest";

import { compileRenderGraph } from "./compile.js";
import { buildFfmpegPlan } from "./ffmpeg-plan.js";
import type { BlurNode, PlaceNode } from "./graph.js";
import { EXPORT_PRESETS, type ExportPresetId } from "./presets.js";

const S = 1_000_000;
const run = promisify(execFile);

const STYLE = {
  fontFamily: "sans-serif",
  fontSizePx: 60,
  color: "#ffffff",
  backgroundColor: "#ff00ff",
  align: "center" as const,
};

/** A 1 s video with a caption (magenta box) and a blur over its left half. */
function project(uri: string): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("render-4k");
  const probe = MEDIA_FIXTURES.youtubeImage.expectedProbe;
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "clip",
    kind: "video",
    sourceUri: uri,
    probe: {
      ...probe,
      durationUs: S,
      streams: [{ ...probe.streams[0]!, width: 1280, height: 720, frameRate: 30, durationUs: S }],
    },
  } as Partial<SourceAssetV1>);
  builder.withTrack("video", { id: "v" });
  builder.withTrack("caption", { id: "c", order: 1 });
  builder.withTrack("graphic", { id: "g", order: 2 });
  builder.withClip("v", "clip", {
    id: "shot",
    timelineStartUs: 0,
    timelineDurationUs: S,
    sourceStartUs: 0,
    sourceDurationUs: S,
  });
  builder.withClip("c", null, {
    id: "cap",
    timelineStartUs: 0,
    timelineDurationUs: S,
    generatedContent: { type: "caption", text: "Halves", style: STYLE },
  });
  builder.withClip("g", null, {
    id: "hide",
    timelineStartUs: 0,
    timelineDurationUs: S,
    generatedContent: {
      type: "blur",
      shape: "rectangle",
      region: { x: 0, y: 0, width: 0.5, height: 0.5 },
      strengthPx: 10,
    },
  } as Partial<ClipV1>);
  return builder.build() as ProjectSnapshotV1;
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

describe("YouTube 4K export", () => {
  it("is 3840x2160 and places everything as the 1080p export does, twice as large", () => {
    expect(EXPORT_PRESETS.youtube_4k).toMatchObject({
      width: 3840,
      height: 2160,
      aspectRatio: "16:9",
    });
    const hd = compile(project("file:///media/clip.mp4"), "youtube");
    const uhd = compile(project("file:///media/clip.mp4"), "youtube_4k");
    const place = (graph: typeof hd) =>
      graph.nodes.find((node): node is PlaceNode => node.type === "place");
    expect(place(uhd)).toMatchObject({
      width: place(hd)!.width * 2,
      height: place(hd)!.height * 2,
      centerX: place(hd)!.centerX * 2,
      centerY: place(hd)!.centerY * 2,
    });
    const blur = (graph: typeof hd) =>
      graph.nodes.find((node): node is BlurNode => node.type === "blur");
    expect(blur(uhd)).toMatchObject({ width: 1920, height: 1080, sigma: blur(hd)!.sigma * 2 });
    // Captions are laid out on the Timeline's 1920x1080 canvas; libass scales them up.
    const script = buildFfmpegPlan(uhd, { scriptPath: () => "/tmp/c.ass" }).scripts[0]?.content;
    expect(script).toContain("PlayResX: 1920");
    expect(script).toContain("PlayResY: 1080");
  });
});

const ffmpeg = await run("ffmpeg", ["-hide_banner", "-version"]).then(
  () => true,
  () => false,
);

/** Height in rows of the magenta caption box, from a frame scaled down to 1920x1080. */
async function captionBoxRows(file: string): Promise<number> {
  const { stdout } = await run(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-ss",
      "0.5",
      "-i",
      file,
      "-frames:v",
      "1",
      "-vf",
      "scale=1920:1080:flags=area,format=rgb24",
      "-f",
      "rawvideo",
      "-",
    ],
    { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
  );
  let rows = 0;
  for (let y = 0; y < 1080; y += 1) {
    let magenta = 0;
    for (let x = 0; x < 1920; x += 4) {
      const i = (y * 1920 + x) * 3;
      if ((stdout[i] ?? 0) > 200 && (stdout[i + 1] ?? 255) < 80 && (stdout[i + 2] ?? 0) > 200)
        magenta += 1;
    }
    if (magenta > 10) rows += 1;
  }
  return rows;
}

describe.skipIf(!ffmpeg)("YouTube 4K with real FFmpeg", () => {
  it("renders 3840x2160 with the caption the same size, relative to the frame, as in 1080p", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencut-4k-"));
    try {
      const source = join(root, "clip.mp4");
      await run("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=s=1280x720:d=1:r=30",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        source,
      ]);
      const rows: number[] = [];
      for (const preset of ["youtube", "youtube_4k"] as const) {
        const output = join(root, `${preset}.mp4`);
        const plan = buildFfmpegPlan(compile(project(pathToFileURL(source).href), preset, output), {
          scriptPath: (index) => join(root, "tmp", `${preset}-${String(index)}.ass`),
        });
        for (const script of plan.scripts) {
          await mkdir(dirname(script.path), { recursive: true });
          await writeFile(script.path, script.content);
        }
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
        const { stdout } = await run("ffprobe", [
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
        expect(stdout.trim()).toBe(preset === "youtube" ? "1920,1080" : "3840,2160");
        rows.push(await captionBoxRows(output));
      }
      expect(rows[0]).toBeGreaterThan(40);
      expect(Math.abs((rows[1] ?? 0) - (rows[0] ?? 0))).toBeLessThanOrEqual(3);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});
