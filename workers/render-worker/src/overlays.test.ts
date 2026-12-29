import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { createCanvas } from "@napi-rs/canvas";
import type { ClipAnimationV1, ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
import {
  createMediaProcessAdapters,
  createProjectMediaPathPolicy,
  resolveMediaExecutable,
} from "@opencut/media-process";
import { composeAt, drawComposition, type Canvas2DLike } from "@opencut/preview-engine";
import { compileRenderGraph, EXPORT_PRESETS, type ExportPreset } from "@opencut/render-graph";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { DEFAULT_TEXT_STYLE } from "@opencut/text-render";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { runRenderJob } from "./job-runner.js";
import { drawnFrameTimeUs, drawOverlays, registerBundledFonts } from "./overlay-frames.js";
import { RenderWorkerJobSchema } from "./protocol.js";

/*
 * Overlays drawn by the Render Worker (Requirements 9.2, 9.4): Text Overlays and animated
 * pictures are exported with the Preview's compositor, so each exported frame matches the
 * frame the Preview draws at the same time.
 */

const S = 1_000_000;
const W = 640;
const H = 360;
const FPS = 30;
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
  workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-overlays-")));
  await mkdir(join(workspace, "media"));
});

afterEach(async () => {
  await rm(workspace, { recursive: true, force: true });
});

const FADE_IN: ClipAnimationV1 = {
  in: { preset: "fade", durationUs: S, easing: "ease_out" },
  out: null,
  emphasis: null,
  keyframes: [],
};

function logo(uri: string): Partial<SourceAssetV1> {
  return {
    id: "logo",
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
          width: 160,
          height: 90,
          frameRate: null,
          sampleRate: null,
          channels: null,
        },
      ],
    },
  };
}

/**
 * 2 s: a Text Overlay "Fractions" fading in over the first second (an animated, drawn
 * video), and a logo at half opacity in the corner (one still picture).
 */
function project(logoUri: string): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("overlays");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, logo(logoUri));
  builder.withTrack("graphic", { id: "g", order: 0 });
  builder.withTrack("graphic", { id: "titles", order: 1 });
  builder.withClip("g", "logo", {
    id: "logo-clip",
    timelineStartUs: 0,
    timelineDurationUs: 2 * S,
    sourceStartUs: 0,
    sourceDurationUs: 2 * S,
    gain: null,
  });
  builder.withClip("titles", null, {
    id: "title",
    timelineStartUs: 0,
    timelineDurationUs: 2 * S,
    generatedContent: {
      type: "text",
      text: "Fractions",
      style: {
        fontFamily: "sans-serif",
        fontSizePx: 40,
        color: "#ffffff",
        backgroundColor: null,
        align: "center",
      },
      textStyle: {
        ...DEFAULT_TEXT_STYLE,
        fontId: "montserrat",
        fontSizePx: 160,
        outline: { color: "#ff3366", widthPx: 6 },
      },
    },
  });
  const snapshot = builder.build() as ProjectSnapshotV1;
  const variant = snapshot.variants[snapshot.activeVariantId]!;
  snapshot.variants[snapshot.activeVariantId] = {
    ...variant,
    tracks: variant.tracks.map((track) => ({
      ...track,
      clips: track.clips.map((clip) =>
        clip.id === "title"
          ? { ...clip, animation: FADE_IN }
          : {
              ...clip,
              opacity: 0.5,
              transform: {
                x: 0.35,
                y: -0.35,
                scale: 0.25,
                rotationDeg: 10,
                cropTop: 0,
                cropRight: 0,
                cropBottom: 0,
                cropLeft: 0,
              },
            },
      ),
    })),
  };
  return snapshot;
}

/** The Preview's frame at `timeUs`, at the export size, as RGB bytes. */
async function previewFrame(snapshot: ProjectSnapshotV1, timeUs: number, logoPath: string) {
  registerBundledFonts();
  const { loadImage } = await import("@napi-rs/canvas");
  const image = await loadImage(logoPath);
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

/** Mean absolute difference of two RGB frames, in percent. */
function compare(a: Buffer, b: Buffer): number {
  let sum = 0;
  for (let index = 0; index < a.length; index += 1) sum += Math.abs(a[index]! - b[index]!);
  return (sum / a.length / 255) * 100;
}

describe.skipIf(!ffmpegAvailable)("overlays drawn by the Render Worker", () => {
  it("exports Text Overlays and animated pictures as the Preview draws them", async () => {
    const ffmpeg = await resolveMediaExecutable("ffmpeg");
    const logoPath = join(workspace, "media", "logo.png");
    await run(ffmpeg, [
      ...["-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi"],
      ...["-i", "testsrc2=s=160x90:d=1", "-frames:v", "1", logoPath],
    ]);
    const snapshot = project(pathToFileURL(logoPath).href);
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
      fps: FPS,
      video: { ...EXPORT_PRESETS.youtube.video, speed: "ultrafast", crf: 4 },
    };
    const graph = compileRenderGraph(snapshot, {
      preset,
      outputPath: join(dirs.renderOutputRoot, "overlays.mp4"),
      renderRoot: dirs.renderOutputRoot,
    });
    expect(graph.nodes.filter((node) => node.type === "drawn").map((node) => node.id)).toEqual([
      "source:logo-clip",
      "source:title",
    ]);
    const spec = RenderWorkerJobSchema.parse({
      protocolVersion: 1,
      jobId: "overlays",
      projectId: "p1",
      graph: JSON.parse(JSON.stringify(graph)) as unknown,
      directories: dirs,
      mediaRoots: [join(workspace, "media")],
      workDirectory: join(dirs.temporaryRoot, "renders", "overlays"),
      timeoutMs: 120_000,
    });
    // The logo never changes, so it is one still picture; the fading title is a video.
    const scratch = join(dirs.temporaryRoot, "check");
    await mkdir(scratch, { recursive: true });
    const drawn = await drawOverlays(graph, {
      workDirectory: scratch,
      policy: createProjectMediaPathPolicy(
        { ...dirs, proxyRoot: dirs.temporaryRoot },
        { mediaRoots: [join(workspace, "media")] },
      ),
      media: createMediaProcessAdapters(),
      timeoutMs: 60_000,
    });
    expect(Object.fromEntries(drawn)).toEqual({
      "source:logo-clip": { path: join(scratch, "overlay-0.png"), still: true },
      "source:title": { path: join(scratch, "overlay-1.mkv"), still: false },
    });

    const output = await runRenderJob(spec, { media: createMediaProcessAdapters() });

    for (const frame of [6, 15, 45]) {
      const { stdout } = await run(
        ffmpeg,
        [
          ...["-nostdin", "-hide_banner", "-loglevel", "error", "-i", output.path],
          ...["-vf", `select=eq(n\\,${String(frame)})`, "-frames:v", "1"],
          ...["-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
        ],
        { encoding: "buffer", maxBuffer: 1 << 24 },
      );
      const timeUs = drawnFrameTimeUs(
        { firstFrame: 0 } as Parameters<typeof drawnFrameTimeUs>[0],
        FPS,
        frame,
      );
      const preview = await previewFrame(snapshot, timeUs, logoPath);
      // Measured about 0.2%, which is H.264 at this quality. A logo drawn at full
      // opacity instead of half already makes 1.4%.
      expect(compare(stdout, preview)).toBeLessThan(0.6);
    }
    // The title is there and fades in.
    const middleBrightness = async (frame: number) => {
      const { stdout } = await run(
        ffmpeg,
        [
          ...["-nostdin", "-hide_banner", "-loglevel", "error", "-i", output.path],
          ...["-vf", `select=eq(n\\,${String(frame)}),crop=${String(W)}:40:0:160`],
          ...["-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
        ],
        { encoding: "buffer", maxBuffer: 1 << 24 },
      );
      return stdout.reduce((sum, value) => sum + value, 0) / stdout.length;
    };
    const early = await middleBrightness(3);
    const later = await middleBrightness(15);
    const settled = await middleBrightness(45);
    expect(early).toBeLessThan(later);
    expect(later).toBeLessThan(settled + 0.5);
    expect(settled).toBeGreaterThan(20);
  }, 120_000);
});
