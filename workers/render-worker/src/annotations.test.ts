import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { createCanvas, loadImage } from "@napi-rs/canvas";
import type { AnnotationShape, ClipV1, ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
import { createMediaProcessAdapters, resolveMediaExecutable } from "@opencut/media-process";
import { composeAt, drawComposition, type Canvas2DLike } from "@opencut/preview-engine";
import { compileRenderGraph, EXPORT_PRESETS, type ExportPreset } from "@opencut/render-graph";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runRenderJob } from "./job-runner.js";
import { registerBundledFonts } from "./overlay-frames.js";
import { RenderWorkerJobSchema } from "./protocol.js";

/*
 * Annotations are drawn by the Render Worker with the Preview's own drawing code, so each
 * exported frame matches the Preview at the same time, including an arrow drawing itself.
 */

const S = 1_000_000;
const W = 640;
const H = 360;
const run = promisify(execFile);
const ffmpegAvailable = await Promise.all([
  resolveMediaExecutable("ffmpeg"),
  resolveMediaExecutable("ffprobe"),
]).then(
  () => true,
  () => false,
);

let workspace: string;

beforeEach(async () => {
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-annotations-")));
  await mkdir(join(workspace, "media"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

function slide(uri: string): Partial<SourceAssetV1> {
  return {
    id: "slide",
    kind: "image",
    sourceUri: uri,
    probe: {
      format: "png_pipe",
      durationUs: 60 * S,
      sizeBytes: 1,
      streams: [
        {
          index: 0,
          kind: "video",
          codec: "png",
          durationUs: 60 * S,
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

const annotation = (
  id: string,
  startUs: number,
  shape: AnnotationShape,
  points: [number, number, number, number],
  color: string,
): Partial<ClipV1> => ({
  id,
  timelineStartUs: startUs,
  timelineDurationUs: 2 * S - startUs,
  generatedContent: {
    type: "annotation",
    shape,
    x1: points[0],
    y1: points[1],
    x2: points[2],
    y2: points[3],
    color,
    strokeWidthPx: 8,
    label: shape === "step" ? "2" : shape === "keys" ? "Ctrl + Shift + P" : "",
    ...(shape === "card"
      ? { card: { kind: "quiz" as const, title: "Half?", items: ["1/3", "2/4"], answer: 1 } }
      : {}),
    ...(shape === "code"
      ? {
          code: {
            text: 'def hello(name):\n    return f"Hi {name}"  # greet',
            language: "python" as const,
            highlightLines: [2],
            theme: "dark" as const,
            lineNumbers: true,
          },
        }
      : {}),
  },
});

/**
 * 2 s over a slide: one of each annotation (with a code callout); the keys pop in at 0.5 s, and an arrow and a
 * click ripple start at 1 s.
 */
function project(slideUri: string): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("annotations");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, slide(slideUri));
  builder.withTrack("video", { id: "v", order: 0 });
  builder.withClip("v", "slide", {
    id: "slide-clip",
    timelineStartUs: 0,
    timelineDurationUs: 2 * S,
    sourceStartUs: 0,
    sourceDurationUs: 2 * S,
    gain: null,
  });
  const clips: Partial<ClipV1>[] = [
    annotation("spot", 0, "spotlight", [0.05, 0.05, 0.6, 0.7], "#000000"),
    annotation("mark", 0, "highlight", [0.1, 0.4, 0.5, 0.5], "#ffeb3b"),
    annotation("frame", 0, "box", [0.6, 0.1, 0.95, 0.45], "#e53935"),
    annotation("ring", 0, "circle", [0.65, 0.55, 0.9, 0.9], "#1e88e5"),
    annotation("badge", 0, "step", [0.04, 0.78, 0.12, 0.92], "#43a047"),
    annotation("pointer", S, "arrow", [0.2, 0.9, 0.55, 0.6], "#ff9800"),
    annotation("shortcut", 0.5 * S, "keys", [0.3, 0.02, 0.7, 0.12], "#f5f5f5"),
    annotation("press", S, "click", [0.44, 0.7, 0.52, 0.84], "#ffeb3b"),
    annotation("snippet", 0, "code", [0.55, 0.5, 0.98, 0.7], "#ffd54f"),
    // A small quiz card whose answer shows in the last third (from 1.33 s).
    annotation("quiz", 0, "card", [0.7, 0.72, 0.98, 0.98], "#43a047"),
  ];
  clips.forEach((clip, index) => {
    builder.withTrack("graphic", { id: `g${String(index)}`, order: index + 1 });
    builder.withClip(`g${String(index)}`, null, clip);
  });
  return builder.build() as ProjectSnapshotV1;
}

/** The Preview's frame at `timeUs`, at the export size, as RGB bytes. */
async function previewFrame(snapshot: ProjectSnapshotV1, timeUs: number, slidePath: string) {
  registerBundledFonts();
  const image = await loadImage(slidePath);
  const canvas = createCanvas(W, H);
  const context = canvas.getContext("2d");
  const composition = composeAt(snapshot, timeUs);
  drawComposition(context as unknown as Canvas2DLike, composition, {
    scale: W / composition.canvas.width,
    frameFor: () => ({ image, width: image.width, height: image.height }),
  });
  const rgba = context.getImageData(0, 0, W, H).data;
  const rgb = Buffer.alloc(W * H * 3);
  for (let pixel = 0; pixel < W * H; pixel += 1) {
    rgb[pixel * 3] = rgba[pixel * 4]!;
    rgb[pixel * 3 + 1] = rgba[pixel * 4 + 1]!;
    rgb[pixel * 3 + 2] = rgba[pixel * 4 + 2]!;
  }
  return rgb;
}

/**
 * Mean absolute difference of the brightness (luma) of two RGB frames, in percent. The
 * export's H.264 keeps colour at half resolution, which blurs the colour of thin, strongly
 * coloured lines (0.64% over all channels here); brightness is kept at full resolution, so
 * a shape drawn in a different place or size would show in it. Measured 0.36%: the slide's
 * fine pattern and the shapes' edges, as H.264 at this quality.
 */
function compare(a: Buffer, b: Buffer): number {
  let sum = 0;
  const luma = (rgb: Buffer, i: number) =>
    0.299 * rgb[i]! + 0.587 * rgb[i + 1]! + 0.114 * rgb[i + 2]!;
  for (let index = 0; index < a.length; index += 3)
    sum += Math.abs(luma(a, index) - luma(b, index));
  return (sum / (a.length / 3) / 255) * 100;
}

describe.skipIf(!ffmpegAvailable)("annotations drawn by the Render Worker", () => {
  it("exports every kind of annotation as the Preview draws it", async () => {
    const ffmpeg = await resolveMediaExecutable("ffmpeg");
    const slidePath = join(workspace, "media", "slide.png");
    await run(ffmpeg, [
      ...["-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi"],
      ...["-i", `testsrc2=s=${String(W)}x${String(H)}:d=1`, "-frames:v", "1", slidePath],
    ]);
    const snapshot = project(pathToFileURL(slidePath).href);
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
      outputPath: join(dirs.renderOutputRoot, "annotations.mp4"),
      renderRoot: dirs.renderOutputRoot,
    });
    expect(
      graph.nodes.flatMap((node) => (node.type === "drawn" ? [[node.clipId, node.kind]] : [])),
    ).toEqual([
      ["spot", "annotation"],
      ["mark", "annotation"],
      ["frame", "annotation"],
      ["ring", "annotation"],
      ["badge", "annotation"],
      ["pointer", "annotation"],
      ["shortcut", "annotation"],
      ["press", "annotation"],
      ["snippet", "annotation"],
      ["quiz", "annotation"],
    ]);
    const output = await runRenderJob(
      RenderWorkerJobSchema.parse({
        protocolVersion: 1,
        jobId: "annotations",
        projectId: "p1",
        graph: JSON.parse(JSON.stringify(graph)) as unknown,
        directories: dirs,
        mediaRoots: [join(workspace, "media")],
        workDirectory: join(dirs.temporaryRoot, "renders", "annotations"),
        timeoutMs: 120_000,
      }),
      { media: createMediaProcessAdapters() },
    );

    const exported = async (frame: number) =>
      (
        await run(
          ffmpeg,
          [
            ...["-nostdin", "-hide_banner", "-loglevel", "error", "-i", output.path],
            ...["-vf", `select=eq(n\\,${String(frame)})`, "-frames:v", "1"],
            ...["-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
          ],
          { encoding: "buffer", maxBuffer: 1 << 24 },
        )
      ).stdout;
    // Before the arrow, while the keys pop in, while the arrow draws itself and the click
    // ripples (0.1 s into them), and drawn.
    for (const frame of [15, 17, 33, 40, 50]) {
      const preview = await previewFrame(snapshot, Math.round((frame * S) / 30), slidePath);
      expect(compare(await exported(frame), preview), `frame ${String(frame)}`).toBeLessThan(0.6);
    }
    // The arrow grows: more orange at 0.2 s into it than at 0.1 s.
    const orange = (rgb: Buffer) => {
      let count = 0;
      for (let i = 0; i < rgb.length; i += 3) {
        if (rgb[i]! > 220 && rgb[i + 1]! > 120 && rgb[i + 1]! < 180 && rgb[i + 2]! < 60) count += 1;
      }
      return count;
    };
    expect(orange(await exported(33))).toBeLessThan(orange(await exported(36)));
    expect(orange(await exported(15))).toBeLessThan(orange(await exported(33)));
    // The key caps (light grey, with dark letters) are there from 0.5 s, not before.
    const capsAt = (rgb: Buffer) => {
      let count = 0;
      for (let y = 0; y < Math.round(0.14 * H); y += 1) {
        for (let x = 0; x < W; x += 1) {
          const i = (y * W + x) * 3;
          if (rgb[i]! > 235 && rgb[i + 1]! > 235 && rgb[i + 2]! > 235) count += 1;
        }
      }
      return count;
    };
    expect(capsAt(await exported(10))).toBeLessThan(capsAt(await exported(20)) / 4);
    // The code callout's dark panel (#1e1f29) is in the export, behind its code.
    const panel = (rgb: Buffer) => {
      let count = 0;
      for (let i = 0; i < rgb.length; i += 3) {
        if (
          Math.abs(rgb[i]! - 30) < 8 &&
          Math.abs(rgb[i + 1]! - 31) < 8 &&
          Math.abs(rgb[i + 2]! - 41) < 8
        ) {
          count += 1;
        }
      }
      return count;
    };
    // The frame is 43% by 20% of the picture; the panel is as tall as its two lines, and
    // the code covers some of it.
    expect(panel(await exported(50))).toBeGreaterThan(W * H * 0.43 * 0.2 * 0.3);
  }, 120_000);
});
