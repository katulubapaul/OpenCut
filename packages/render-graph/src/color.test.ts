import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  applyColorMatrix,
  colorMatrix,
  type ClipV1,
  type ColorAdjustmentsV1,
  type ProjectSnapshotV1,
} from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { describe, expect, it } from "vitest";

import { compileRenderGraph } from "./compile.js";
import { buildFfmpegPlan, colorMixer } from "./ffmpeg-plan.js";
import type { PlaceNode } from "./graph.js";
import { EXPORT_PRESETS } from "./presets.js";
import { RenderGraphSchema } from "./schema.js";

const S = 1_000_000;
const run = promisify(execFile);

/** A full-screen 1920x1080 picture for 1 s, with `color`. */
function project(uri: string, color?: ColorAdjustmentsV1): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("render-color");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "pic", sourceUri: uri });
  builder.withTrack("video", { id: "v" });
  builder.withClip("v", "pic", {
    id: "shot",
    timelineStartUs: 0,
    timelineDurationUs: S,
    sourceStartUs: 0,
    sourceDurationUs: S,
    ...(color === undefined ? {} : { color }),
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

const WARM: ColorAdjustmentsV1 = { brightness: 20, contrast: 30, saturation: -40, temperature: 60 };

describe("colour correction in exports", () => {
  it("puts the shared colour matrix on the clip's placed layer", () => {
    const graph = compile(project("file:///media/pic.png", WARM));
    const place = graph.nodes.find((node): node is PlaceNode => node.type === "place");
    expect(place?.color).toEqual(colorMatrix(WARM));
    expect(RenderGraphSchema.parse(JSON.parse(JSON.stringify(graph)))).toEqual(graph);
    const filters = buildFfmpegPlan(graph, { scriptPath: () => "/tmp/x.ass" }).filterComplex;
    expect(filters).toContain(colorMixer(colorMatrix(WARM)));
    // No colour settings, no filter.
    const plain = compile(project("file:///media/pic.png"));
    expect(plain.nodes.find((node): node is PlaceNode => node.type === "place")).not.toHaveProperty(
      "color",
    );
  });

  it("makes the neutral settings the identity, and grey stays grey at any saturation", () => {
    const neutral = colorMatrix({ brightness: 0, contrast: 0, saturation: 0, temperature: 0 });
    expect(applyColorMatrix(neutral, [0.2, 0.5, 0.9])).toEqual([0.2, 0.5, 0.9]);
    const grey = applyColorMatrix(colorMatrix({ ...WARM, temperature: 0 }), [0.4, 0.4, 0.4]);
    expect(grey[0]).toBeCloseTo(grey[1]);
    expect(grey[1]).toBeCloseTo(grey[2]);
  });
});

const ffmpeg = await run("ffmpeg", ["-hide_banner", "-version"]).then(
  () => true,
  () => false,
);

describe.skipIf(!ffmpeg)("colour correction with real FFmpeg", () => {
  it("produces the colours the shared formula gives", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencut-color-"));
    try {
      const swatches = [
        [200, 100, 50],
        [30, 160, 220],
        [128, 128, 128],
      ] as const;
      for (const [index, rgb] of swatches.entries()) {
        const picture = join(root, `swatch-${String(index)}.png`);
        const hex = rgb.map((value) => value.toString(16).padStart(2, "0")).join("");
        await run("ffmpeg", [
          "-hide_banner",
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          `color=c=0x${hex}:s=1920x1080:d=1`,
          "-frames:v",
          "1",
          picture,
        ]);
        const output = join(root, `out-${String(index)}.mp4`);
        const plan = buildFfmpegPlan(compile(project(pathToFileURL(picture).href, WARM), output), {
          scriptPath: (batch) => join(root, `captions-${String(batch)}.ass`),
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
            "crop=8:8:956:536,scale=1:1:flags=area,format=rgb24",
            "-f",
            "rawvideo",
            "-",
          ],
          { encoding: "buffer" },
        );
        const expected = applyColorMatrix(
          colorMatrix(WARM),
          rgb.map((value) => value / 255) as [number, number, number],
        ).map((value) => value * 255);
        // Within 5 levels of 255: the yuv420p video the export is encoded as rounds by up to
        // 2 levels on its own, and colorchannelmixer rounds each of its four terms.
        for (const channel of [0, 1, 2]) {
          expect.soft(Math.abs((stdout[channel] ?? 0) - (expected[channel] ?? 0))).toBeLessThan(5);
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});
