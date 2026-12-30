import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { ClipV1, ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { describe, expect, it } from "vitest";

import { compileRenderGraph } from "./compile.js";
import { buildFfmpegPlan } from "./ffmpeg-plan.js";
import type { BlurNode } from "./graph.js";
import { EXPORT_PRESETS } from "./presets.js";
import { RenderGraphSchema } from "./schema.js";
import { partGraph } from "./segments.js";

const S = 1_000_000;
const run = promisify(execFile);

type BlurContent = Extract<NonNullable<ClipV1["generatedContent"]>, { type: "blur" }>;

/** A 3 s video with a blur from 1 s to 2 s. */
function project(uri: string, blur: Partial<BlurContent> = {}): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("render-blur");
  const probe = MEDIA_FIXTURES.youtubeImage.expectedProbe;
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "clip",
    kind: "video",
    sourceUri: uri,
    probe: {
      ...probe,
      durationUs: 3 * S,
      streams: [
        { ...probe.streams[0]!, width: 1920, height: 1080, frameRate: 30, durationUs: 3 * S },
      ],
    },
  } as Partial<SourceAssetV1>);
  builder.withTrack("video", { id: "v" });
  builder.withTrack("graphic", { id: "g" });
  builder.withClip("v", "clip", {
    id: "shot",
    timelineStartUs: 0,
    timelineDurationUs: 3 * S,
    sourceStartUs: 0,
    sourceDurationUs: 3 * S,
  });
  builder.withClip("g", null, {
    id: "hide",
    timelineStartUs: S,
    timelineDurationUs: S,
    generatedContent: {
      type: "blur",
      shape: "rectangle",
      region: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
      strengthPx: 20,
      ...blur,
    },
  } as Partial<ClipV1>);
  return builder.build() as ProjectSnapshotV1;
}

function compile(snapshot: ProjectSnapshotV1, outputPath = "/renders/out.mp4") {
  return compileRenderGraph(snapshot, {
    preset: {
      ...EXPORT_PRESETS.youtube,
      video: { ...EXPORT_PRESETS.youtube.video, speed: "ultrafast" },
    },
    outputPath,
    renderRoot: outputPath.slice(0, outputPath.lastIndexOf("/")),
  });
}

const blurOf = (snapshot: ProjectSnapshotV1) =>
  compile(snapshot).nodes.find((node): node is BlurNode => node.type === "blur");

describe("blur in exports", () => {
  it("blurs the region in output pixels, with room around it for the blur to reach", () => {
    expect(blurOf(project("file:///media/clip.mp4"))).toMatchObject({
      x: 480,
      y: 270,
      width: 960,
      height: 540,
      sigma: 20,
      padding: { left: 60, top: 60, right: 60, bottom: 60 },
      startUs: S,
      endUs: 2 * S,
    });
    const graph = compile(project("file:///media/clip.mp4"));
    expect(RenderGraphSchema.parse(JSON.parse(JSON.stringify(graph)))).toEqual(graph);
  });

  it("keeps only the part of the region on the canvas, and skips one off it", () => {
    const edge = blurOf(
      project("file:///m.mp4", { region: { x: -0.1, y: 0.9, width: 0.3, height: 0.5 } }),
    );
    expect(edge).toMatchObject({ x: 0, y: 972, width: 384, height: 108 });
    expect(edge?.padding).toEqual({ left: 0, top: 60, right: 60, bottom: 0 });
    expect(
      blurOf(project("file:///m.mp4", { region: { x: 1, y: 0, width: 0.2, height: 0.2 } })),
    ).toBeUndefined();
  });

  it("is kept in the parts of a long export that it reaches", () => {
    const graph = compile(project("file:///media/clip.mp4"));
    const blurIn = (startUs: number, endUs: number) =>
      partGraph(graph, { startUs, endUs }).nodes.find((node) => node.type === "blur");
    expect(blurIn(0, S)).toBeUndefined();
    expect(blurIn(1_500_000, 3 * S)).toMatchObject({ startUs: 0, endUs: 500_000 });
  });
});

const ffmpeg = await run("ffmpeg", ["-hide_banner", "-version"]).then(
  () => true,
  () => false,
);

/** Mean absolute difference between neighbouring pixels: high for detail, low when blurred. */
async function detail(file: string, atS: number, crop: string): Promise<number> {
  const { stdout } = await run(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-ss",
      String(atS),
      "-i",
      file,
      "-frames:v",
      "1",
      "-vf",
      `crop=${crop},format=gray`,
      "-f",
      "rawvideo",
      "-",
    ],
    { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
  );
  const width = Number(crop.split(":")[0]);
  let sum = 0;
  let count = 0;
  for (let index = 1; index < stdout.length; index += 1) {
    if (index % width === 0) continue;
    sum += Math.abs((stdout[index] ?? 0) - (stdout[index - 1] ?? 0));
    count += 1;
  }
  return sum / count;
}

describe.skipIf(!ffmpeg)("blur with real FFmpeg", () => {
  it("blurs only the region, only while the blur lasts, and leaves an oval's corners sharp", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencut-blur-"));
    try {
      const source = join(root, "clip.mp4");
      await run("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        // A fine checkerboard: detail everywhere, which a blur removes.
        "color=c=black:s=1920x1080:r=30:d=3,geq=lum='255*mod(floor(X/4)+floor(Y/4),2)':cb=128:cr=128",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        source,
      ]);
      const render = async (name: string, blur: Partial<BlurContent>) => {
        const output = join(root, `${name}.mp4`);
        const plan = buildFfmpegPlan(compile(project(pathToFileURL(source).href, blur), output), {
          scriptPath: (index) => join(root, `captions-${String(index)}.ass`),
        });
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
        return output;
      };
      const rect = await render("rect", {});
      // The middle of the region (the region is 480-1440 x 270-810).
      const middle = "400:200:760:440";
      // Outside the region, top-left.
      const outside = "300:200:20:20";
      const sharp = await detail(rect, 0.5, middle);
      const blurred = await detail(rect, 1.5, middle);
      expect(blurred).toBeLessThan(sharp / 3);
      expect(
        Math.abs((await detail(rect, 1.5, outside)) - (await detail(rect, 0.5, outside))),
      ).toBeLessThan(sharp * 0.25);
      expect(await detail(rect, 2.5, middle)).toBeGreaterThan(sharp * 0.6);

      const oval = await render("oval", { shape: "ellipse" });
      // The region's top-left corner is outside the oval, so it stays sharp; the centre is blurred.
      const corner = "100:60:490:280";
      expect(await detail(oval, 1.5, corner)).toBeGreaterThan(
        (await detail(rect, 1.5, corner)) * 2,
      );
      expect(await detail(oval, 1.5, middle)).toBeLessThan(sharp / 3);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});
