import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  zoomViewAt,
  type ClipV1,
  type ProjectSnapshotV1,
  type SourceAssetV1,
} from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { describe, expect, it } from "vitest";

import { compileRenderGraph } from "./compile.js";
import { buildFfmpegPlan } from "./ffmpeg-plan.js";
import type { RenderGraph, ZoomNode } from "./graph.js";
import { EXPORT_PRESETS } from "./presets.js";
import { RenderGraphSchema } from "./schema.js";
import { partGraph, stillGraph } from "./segments.js";

const S = 1_000_000;
const run = promisify(execFile);
const ZOOM = { center: { x: 0.25, y: 0.3 }, scale: 2, rampUs: 500_000 };

/** A 4 s video with a 2x zoom towards the top left from 1 s to 3 s, easing for 0.5 s. */
function project(uri: string, zoom: boolean): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("render-zoom");
  const probe = MEDIA_FIXTURES.youtubeImage.expectedProbe;
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "clip",
    kind: "video",
    sourceUri: uri,
    probe: {
      ...probe,
      durationUs: 4 * S,
      streams: [
        { ...probe.streams[0]!, width: 1920, height: 1080, frameRate: 30, durationUs: 4 * S },
      ],
    },
  } as Partial<SourceAssetV1>);
  builder.withTrack("video", { id: "v" });
  builder.withTrack("graphic", { id: "g" });
  builder.withClip("v", "clip", {
    id: "shot",
    timelineStartUs: 0,
    timelineDurationUs: 4 * S,
    sourceStartUs: 0,
    sourceDurationUs: 4 * S,
  });
  if (zoom) {
    builder.withClip("g", null, {
      id: "closer",
      timelineStartUs: S,
      timelineDurationUs: 2 * S,
      generatedContent: { type: "zoom", ...ZOOM },
    } as Partial<ClipV1>);
  }
  return builder.build() as ProjectSnapshotV1;
}

function compile(snapshot: ProjectSnapshotV1, outputPath = "/renders/out.mp4") {
  return compileRenderGraph(snapshot, {
    preset: {
      ...EXPORT_PRESETS.youtube,
      video: { ...EXPORT_PRESETS.youtube.video, speed: "ultrafast", crf: 10 },
    },
    outputPath,
    renderRoot: outputPath.slice(0, outputPath.lastIndexOf("/")),
  });
}

const zoomOf = (graph: RenderGraph) =>
  graph.nodes.find((node): node is ZoomNode => node.type === "zoom");

describe("zoom in exports", () => {
  it("is a node over the picture below it, with the clip's timing for its ease", () => {
    const graph = compile(project("file:///media/clip.mp4", true));
    expect(zoomOf(graph)).toMatchObject({
      centerX: 0.25,
      centerY: 0.3,
      scale: 2,
      rampUs: 500_000,
      clipStartUs: S,
      clipEndUs: 3 * S,
      startUs: S,
      endUs: 3 * S,
    });
    expect(RenderGraphSchema.parse(graph)).toEqual(graph);
    const plan = buildFfmpegPlan(graph, { scriptPath: () => "/tmp/c.ass" });
    // Every frame of the eases has its own crop (15 in, 14 out: the clip ends at frame
    // 90); the 31 frames of the hold share one.
    expect(plan.filterComplex).toContain("split=31[Z0m]");
    expect(plan.filterComplex).toContain(
      "[Z0s15]trim=start_frame=45:end_frame=76,crop=960:540:0:54,scale=1920:1080:flags=bicubic,setsar=1",
    );
    expect(plan.filterComplex).toContain(
      "concat=n=30:v=1:a=0,settb=1/30,setpts=N+30,format=rgba[Z0]",
    );
  });

  it("keeps the ease of the whole clip when a part of a long Timeline cuts through it", () => {
    const graph = compile(project("file:///media/clip.mp4", true));
    const part = partGraph(graph, { startUs: 2 * S, endUs: 4 * S });
    expect(zoomOf(part)).toMatchObject({ clipStartUs: -S, clipEndUs: S, startUs: 0, endUs: S });
    // A still in the hold shows the held view.
    const still = stillGraph(graph, 2 * S, "/renders/frame.png");
    expect(zoomOf(still)).toMatchObject({ clipStartUs: -S, clipEndUs: S });
  });
});

const ffmpeg = await run("ffmpeg", ["-hide_banner", "-version"]).then(
  () => true,
  () => false,
);

describe.skipIf(!ffmpeg)("zoom with real FFmpeg", () => {
  async function execute(graph: RenderGraph) {
    const plan = buildFfmpegPlan(graph, { scriptPath: () => "/tmp/unused.ass" });
    await run(
      "ffmpeg",
      [
        ...["-hide_banner", "-loglevel", "error", "-y"],
        ...plan.inputs.flatMap((input) => [...input.options, "-i", input.path]),
        ...["-filter_complex", plan.filterComplex, ...plan.outputOptions, plan.outputPath],
      ],
      { maxBuffer: 1 << 24 },
    );
  }

  /** Frame `index` of a video, cropped first when `crop` is set, as 480x270 RGB bytes. */
  async function frame(path: string, index: number, crop = ""): Promise<Buffer> {
    const { stdout } = await run(
      "ffmpeg",
      [
        ...["-hide_banner", "-loglevel", "error", "-i", path],
        ...[
          "-vf",
          `select=eq(n\\,${String(index)})${crop === "" ? "" : `,${crop}`},scale=480:270:flags=area`,
        ],
        ...["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
      ],
      { encoding: "buffer", maxBuffer: 1 << 24 },
    );
    return stdout;
  }

  const difference = (a: Buffer, b: Buffer) => {
    let sum = 0;
    for (let i = 0; i < a.length; i += 1) sum += Math.abs((a[i] ?? 0) - (b[i] ?? 0));
    return sum / a.length;
  };

  it("shows exactly the zoomed part of the frame below, frame by frame", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencut-zoom-"));
    try {
      const source = join(root, "clip.mp4");
      await run("ffmpeg", [
        ...["-hide_banner", "-loglevel", "error"],
        ...["-f", "lavfi", "-i", "testsrc2=s=1920x1080:d=4:r=30"],
        ...["-c:v", "libx264", "-preset", "ultrafast", "-crf", "8", "-pix_fmt", "yuv420p", source],
      ]);
      const plain = join(root, "plain.mp4");
      const zoomed = join(root, "zoomed.mp4");
      await execute(compile(project(pathToFileURL(source).href, false), plain));
      await execute(compile(project(pathToFileURL(source).href, true), zoomed));

      // Before, in the ease in, in the hold, in the ease out, and after.
      for (const index of [15, 37, 60, 82, 100]) {
        const view = zoomViewAt(ZOOM, (index * S) / 30 - S, 2 * S);
        const inside = index >= 30 && index < 90;
        const width = Math.round(view.width * 1920);
        const height = Math.round(view.height * 1080);
        const crop = inside
          ? `crop=${String(width)}:${String(height)}:${String(Math.round(view.x * 1920))}:${String(Math.round(view.y * 1080))}`
          : "";
        const expected = await frame(plain, index, crop);
        const actual = await frame(zoomed, index);
        expect(difference(actual, expected), `frame ${String(index)}`).toBeLessThan(3);
        if (index === 60) {
          // And it really is zoomed: the unzoomed frame looks clearly different.
          expect(difference(actual, await frame(plain, index))).toBeGreaterThan(15);
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 180_000);
});
