import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { describe, expect, it } from "vitest";

import { assColour, assScript, assText, assTime } from "./ass.js";
import { compileRenderGraph } from "./compile.js";
import { RENDER_GRAPH_ISSUE_CODES as CODES, RenderGraphError } from "./errors.js";
import { buildFfmpegPlan, escapeFilterValue } from "./ffmpeg-plan.js";
import type { RenderGraph, RenderNode } from "./graph.js";
import { EXPORT_PRESETS } from "./presets.js";
import { isInsideDirectory, validateRenderGraph } from "./validate.js";

const S = 1_000_000;
const ROOT = "/data/projects/p1/renders";
const STYLE = {
  fontFamily: "sans-serif",
  fontSizePx: 40,
  color: "#ffffff",
  backgroundColor: "rgba(0, 0, 0, 0.5)",
  align: "center" as const,
};

function videoAsset(
  id: string,
  uri: string,
  width = 320,
  height = 180,
  audio = true,
): Partial<SourceAssetV1> {
  return {
    id,
    kind: "video",
    sourceUri: uri,
    probe: {
      format: "matroska,webm",
      durationUs: 10 * S,
      sizeBytes: 1_000,
      streams: [
        {
          index: 0,
          kind: "video",
          codec: "vp9",
          durationUs: 10 * S,
          width,
          height,
          frameRate: 30,
          sampleRate: null,
          channels: null,
        },
        ...(audio
          ? [
              {
                index: 1,
                kind: "audio" as const,
                codec: "opus",
                durationUs: 10 * S,
                width: null,
                height: null,
                frameRate: null,
                sampleRate: 48_000,
                channels: 2,
              },
            ]
          : []),
      ],
    },
  };
}

/** Video 0-2 s and 2-4 s on Video 1, a caption track ordered below Graphics, audio narration. */
function lesson(uri = "file:///media/lecture.webm"): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("render");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, videoAsset("lecture", uri));
  builder.withAsset(MEDIA_FIXTURES.spokenAudio, {
    id: "voice",
    sourceUri: "file:///media/voice.wav",
  });
  builder.withTrack("caption", { id: "captions", order: 0 });
  builder.withTrack("video", { id: "video", order: 1 });
  builder.withTrack("graphic", { id: "titles", order: 2 });
  builder.withTrack("audio", { id: "narration", order: 3 });
  builder.withClip("video", "lecture", {
    id: "b",
    timelineStartUs: 2 * S,
    timelineDurationUs: 2 * S,
    sourceStartUs: 5 * S,
    sourceDurationUs: 2 * S,
    gain: 1,
  });
  builder.withClip("video", "lecture", {
    id: "a",
    timelineStartUs: 0,
    timelineDurationUs: 2 * S,
    sourceStartUs: S,
    sourceDurationUs: 2 * S,
    gain: 0,
  });
  builder.withClip("captions", null, {
    id: "cap",
    timelineStartUs: 500_000,
    timelineDurationUs: S,
    generatedContent: { type: "caption", text: "Halves", style: STYLE },
  });
  builder.withClip("titles", null, {
    id: "title",
    timelineStartUs: 0,
    timelineDurationUs: S,
    generatedContent: { type: "text", text: "Fractions", style: STYLE },
  });
  builder.withClip("titles", null, {
    id: "chapter",
    timelineStartUs: S,
    timelineDurationUs: S,
    generatedContent: { type: "chapter_marker", title: "Part 1" },
  });
  builder.withClip("narration", "voice", {
    id: "voice-clip",
    timelineStartUs: 0,
    timelineDurationUs: 250_000,
    gain: 0.5,
  });
  return builder.build() as ProjectSnapshotV1;
}

const compile = (snapshot: ProjectSnapshotV1, preset: "youtube" | "tiktok" = "youtube") =>
  compileRenderGraph(snapshot, { preset, outputPath: `${ROOT}/lesson.mp4`, renderRoot: ROOT });

function issuesOf(run: () => unknown) {
  try {
    run();
  } catch (error) {
    if (error instanceof RenderGraphError) return error.issues;
    throw error;
  }
  throw new Error("Expected a RenderGraphError");
}

describe("compileRenderGraph", () => {
  it("builds a normalized graph in composition order", () => {
    const graph = compile(lesson());
    expect(graph.nodes.map((node) => node.id)).toEqual([
      "canvas",
      // Captions are on the lowest track, so video covers them: text first.
      "source:a",
      "trim:a",
      "text:0",
      "place:a",
      "overlay:a",
      "source:b",
      "trim:b",
      "place:b",
      "overlay:b",
      "audio:b",
      "source:voice-clip",
      "trim:voice-clip",
      "audio:voice-clip",
      // Titles are drawn last, over everything visual before them.
      "text:1",
      "mix",
      "encode",
    ]);
    const node = (id: string) => graph.nodes.find((item) => item.id === id) as RenderNode;
    expect(node("text:0")).toMatchObject({
      base: "canvas",
      items: [{ clipId: "cap", kind: "caption", startUs: 500_000, endUs: 1_500_000 }],
    });
    expect(node("overlay:a")).toMatchObject({
      base: "text:0",
      layer: "place:a",
      startUs: 0,
      endUs: 2 * S,
    });
    expect(node("place:a")).toMatchObject({
      crop: { x: 0, y: 0, width: 320, height: 180 },
      width: 1920,
      height: 1080,
      centerX: 960,
      centerY: 540,
      rotationDeg: 0,
    });
    expect(node("trim:b")).toMatchObject({
      sourceStartUs: 5 * S,
      sourceDurationUs: 2 * S,
      timelineDurationUs: 2 * S,
    });
    // Gain 0 is silent; the chapter marker is not drawn.
    expect(graph.nodes.some((item) => item.id === "audio:a")).toBe(false);
    expect(node("text:1")).toMatchObject({
      base: "overlay:b",
      items: [{ clipId: "title", kind: "text" }],
    });
    expect(node("audio:voice-clip")).toMatchObject({ gain: 0.5, delayUs: 0 });
    expect(node("mix")).toMatchObject({
      inputs: ["audio:b", "audio:voice-clip"],
      durationUs: 4 * S,
    });
    expect(node("encode")).toMatchObject({
      video: "text:1",
      audio: "mix",
      outputPath: `${ROOT}/lesson.mp4`,
    });
    expect(graph).toMatchObject({ revision: 0, durationUs: 4 * S, outputNodeId: "encode" });
    expect(validateRenderGraph(graph, { renderRoot: ROOT })).toEqual([]);
  });

  it("is deterministic and independent of clip storage order", () => {
    const snapshot = lesson();
    const reordered = structuredClone(snapshot);
    const variant = reordered.variants[reordered.activeVariantId]!;
    variant.tracks.reverse();
    for (const track of variant.tracks) track.clips.reverse();
    expect(compile(reordered)).toEqual(compile(snapshot));
  });

  it("places transformed and cropped layers like the Preview compositor", () => {
    const snapshot = lesson();
    const clip = snapshot.variants[snapshot.activeVariantId]!.tracks.find(
      (track) => track.id === "video",
    )!.clips.find((item) => item.id === "a")!;
    clip.transform = {
      x: 0.25,
      y: -0.1,
      scale: 0.5,
      rotationDeg: 15,
      cropTop: 0,
      cropRight: 0.5,
      cropBottom: 0,
      cropLeft: 0,
    };
    const place = compile(snapshot).nodes.find((node) => node.id === "place:a");
    // Left half of 320x180 (160x180) contained in 1920x1080 is 960x1080; half scale is 480x540.
    expect(place).toMatchObject({
      crop: { x: 0, y: 0, width: 160, height: 180 },
      width: 480,
      height: 540,
      centerX: 1440,
      centerY: 432,
      rotationDeg: 15,
    });
  });

  it("reports every clip with missing, unavailable, or unusable media at once", () => {
    const snapshot = lesson();
    snapshot.assets["lecture"] = { ...snapshot.assets["lecture"]!, availability: "missing" };
    snapshot.variants[snapshot.activeVariantId]!.tracks.find(
      (track) => track.id === "narration",
    )!.clips.push({
      id: "ghost",
      assetId: "deleted",
      timelineStartUs: 3 * S,
      timelineDurationUs: S,
      sourceStartUs: 0,
      sourceDurationUs: S,
      transform: null,
      gain: 1,
      generatedContent: null,
    });
    const issues = issuesOf(() => compile(snapshot));
    expect(issues.map((issue) => [issue.code, issue.clipId])).toEqual([
      [CODES.assetUnavailable, "a"],
      [CODES.assetUnavailable, "b"],
      [CODES.assetMissing, "ghost"],
    ]);
    expect(issues[0]?.message).toBe(
      "A clip at 00:00.000 uses lecture.webm, which is missing. Relink the file before exporting.",
    );
  });

  it("refuses the wrong orientation, an empty timeline, and unsupported speeds", () => {
    expect(issuesOf(() => compile(lesson(), "tiktok")).map((issue) => issue.code)).toEqual([
      CODES.aspectMismatch,
    ]);
    const empty = new ProjectBuilder("empty").build() as ProjectSnapshotV1;
    expect(issuesOf(() => compile(empty)).map((issue) => issue.code)).toContain(
      CODES.emptyTimeline,
    );
    const fast = lesson();
    const clip = fast.variants[fast.activeVariantId]!.tracks.find(
      (track) => track.id === "video",
    )!.clips.find((item) => item.id === "b")!;
    // 2 s of source in 0.4 s is 500%, faster than the 400% exports support.
    clip.timelineDurationUs = 400_000;
    expect(issuesOf(() => compile(fast)).map((issue) => [issue.code, issue.clipId])).toEqual([
      [CODES.speedUnsupported, "b"],
    ]);
  });
});

describe("validateRenderGraph", () => {
  const base = () => compile(lesson());
  const withNodes = (graph: RenderGraph, nodes: RenderNode[]): RenderGraph => ({ ...graph, nodes });
  const codes = (graph: RenderGraph, root = ROOT) =>
    validateRenderGraph(graph, { renderRoot: root }).map((issue) => issue.code);

  it("finds cycles, dangling inputs, duplicate nodes, and extra outputs", () => {
    const graph = base();
    const cyclic = withNodes(
      graph,
      graph.nodes.map((node) =>
        node.id === "overlay:a" ? { ...node, base: "overlay:b" } : node,
      ) as RenderNode[],
    );
    expect(codes(cyclic)).toContain(CODES.cycle);
    const dangling = withNodes(
      graph,
      graph.nodes.map((node) =>
        node.id === "mix" ? { ...node, inputs: ["audio:nope"] } : node,
      ) as RenderNode[],
    );
    expect(codes(dangling)).toEqual([CODES.danglingInput]);
    expect(codes(withNodes(graph, [...graph.nodes, graph.nodes[0]!]))).toContain(
      CODES.duplicateNode,
    );
    const twoOutputs = withNodes(graph, [
      ...graph.nodes,
      { ...graph.nodes.at(-1)!, id: "encode-2" } as RenderNode,
    ]);
    expect(codes(twoOutputs)).toContain(CODES.outputCount);
  });

  it("checks dimensions, frame rate, encoders, and the output path", () => {
    const graph = base();
    expect(codes({ ...graph, preset: { ...graph.preset, width: 1921 } })).toContain(
      CODES.dimensions,
    );
    expect(codes({ ...graph, preset: { ...graph.preset, fps: 29 } })).toEqual([CODES.frameRate]);
    expect(
      codes({
        ...graph,
        preset: {
          ...graph.preset,
          video: { ...graph.preset.video, encoder: "libx265" as "libx264" },
        },
      }),
    ).toEqual([CODES.encoder]);
    const output = (outputPath: string) =>
      withNodes(
        graph,
        graph.nodes.map((node) => (node.type === "encode" ? { ...node, outputPath } : node)),
      );
    for (const path of [
      `${ROOT}/../escape.mp4`,
      "/tmp/elsewhere.mp4",
      `${ROOT}/lesson.mov`,
      "relative.mp4",
      `${ROOT}/a\0.mp4`,
      ROOT,
    ]) {
      expect(codes(output(path)), path).toEqual([CODES.outputPath]);
    }
    expect(codes(output(`${ROOT}/sub/folder/lesson.MP4`))).toEqual([]);
    expect(isInsideDirectory(ROOT, `${ROOT}-other/x.mp4`)).toBe(false);
  });
});

describe("captions script", () => {
  it("converts colours, escapes text, and formats times", () => {
    expect(assColour("#ff8000")).toEqual({ colour: "&H0080FF&", alpha: "&H00&" });
    expect(assColour("#fff")).toEqual({ colour: "&HFFFFFF&", alpha: "&H00&" });
    expect(assColour("rgba(0, 0, 0, 0.6)")).toEqual({ colour: "&H000000&", alpha: "&H66&" });
    expect(assColour(null)).toBeNull();
    expect(assText("{\\b1}bold\nnext")).toBe("\\{\\\u2060b1\\}bold\\Nnext");
    expect(assTime(3_723_456_789)).toBe("1:02:03.46");
  });

  it("anchors captions above the bottom margin and moves them by the transform", () => {
    const script = assScript({ width: 1080, height: 1920 }, [
      {
        clipId: "c",
        kind: "caption",
        text: "Halves",
        style: STYLE,
        bold: false,
        transform: {
          x: 0.1,
          y: -0.14,
          scale: 1,
          rotationDeg: 0,
          cropTop: 0,
          cropRight: 0,
          cropBottom: 0,
          cropLeft: 0,
        },
        startUs: 0,
        endUs: S,
      },
      {
        clipId: "e",
        kind: "emphasis",
        text: "Key",
        style: { ...STYLE, backgroundColor: null },
        bold: true,
        transform: null,
        startUs: S,
        endUs: 2 * S,
      },
    ]);
    expect(script).toContain("PlayResX: 1080\nPlayResY: 1920");
    // Bottom of the box at 92% height (1766.4), moved up 14% (268.8), minus padding 12.
    expect(script).toContain(
      "Dialogue: 0,0:00:00.00,0:00:01.00,Box,,0,0,0,,{\\an2\\pos(648.0,1485.6)\\fnsans-serif\\fs40\\b0\\1c&HFFFFFF&\\1a&H00&\\3c&H000000&\\3a&H80&\\bord12\\shad0}Halves",
    );
    expect(script).toContain(
      "Dialogue: 1,0:00:01.00,0:00:02.00,Plain,,0,0,0,,{\\an5\\pos(540.0,288.0)\\fnsans-serif\\fs40\\b1\\1c&HFFFFFF&\\1a&H00&\\bord0\\shad0}Key",
    );
  });
});

describe("FFmpeg plan", () => {
  it("seeks each clip's input and composes in graph order", () => {
    const plan = buildFfmpegPlan(compile(lesson()), {
      scriptPath: (index) => `/tmp/job/captions-${String(index)}.ass`,
    });
    expect(plan.inputs).toEqual([
      { path: "/media/lecture.webm", options: ["-ss", "1.000000", "-t", "2.000000"] },
      { path: "/media/lecture.webm", options: ["-ss", "5.000000", "-t", "2.000000"] },
      { path: "/media/voice.wav", options: ["-ss", "0.000000", "-t", "0.250000"] },
    ]);
    const filters = plan.filterComplex.split(";");
    expect(filters[0]).toBe("color=c=black:s=1920x1080:r=30:d=4.000000,format=rgba[canvas]");
    expect(filters[1]).toBe("[canvas]ass=filename=/tmp/job/captions-0.ass[text_0]");
    expect(filters[2]).toBe(
      "[0:v]trim=start=0,setpts=(PTS-STARTPTS)*1.000000+0.000000/TB,fps=30,crop=320:180:0:0,scale=1920:1080:flags=bicubic,format=rgba[place_a]",
    );
    expect(filters[3]).toBe(
      "[text_0][place_a]overlay=x=960.00-w/2:y=540.00-h/2:eof_action=pass:enable='gte(t,0.000000)*lt(t,2.000000)'[overlay_a]",
    );
    expect(filters).toContain(
      "[1:a]atrim=start=0,asetpts=PTS-STARTPTS+2.000000/TB,aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,volume=1.000000[audio_b]",
    );
    expect(filters).toContain(
      "[audio_b][audio_voice_clip]amix=inputs=2:normalize=0:dropout_transition=0,asetpts=N/SR/TB,apad,atrim=duration=4.000000,asetpts=PTS-STARTPTS[mix]",
    );
    expect(filters.at(-1)).toBe("[text_1]format=yuv420p,setsar=1[vout]");
    expect(plan.scripts.map((script) => script.path)).toEqual([
      "/tmp/job/captions-0.ass",
      "/tmp/job/captions-1.ass",
    ]);
    expect(plan.outputOptions.join(" ")).toContain(
      "-map [vout] -map [mix] -c:v libx264 -preset medium -crf 20 -profile:v high -pix_fmt yuv420p",
    );
    expect(plan.outputOptions.join(" ")).toContain(
      "-c:a aac -b:a 192k -ar 48000 -ac 2 -movflags +faststart -t 4.000000 -f mp4",
    );
  });

  it("escapes script paths for the filter graph", () => {
    expect(escapeFilterValue("/tmp/a b/c:d,e'f[g];h\\i")).toBe(
      String.raw`/tmp/a b/c\\:d\,e\\\'f\[g\]\;h\\\\i`,
    );
  });
});

const ffmpeg = await import("node:child_process").then(async () => {
  try {
    await promisify(execFile)("ffmpeg", ["-hide_banner", "-version"]);
    return true;
  } catch {
    return false;
  }
});

describe.skipIf(!ffmpeg)("rendering with real FFmpeg", () => {
  it("renders both presets with captions from an awkward folder name and probes the result", async () => {
    // A space, colon, comma, and quote in the path exercise the filter escaping.
    const root = await mkdtemp(join(tmpdir(), "opencut render: a,b'c "));
    try {
      const media = join(root, "media");
      await mkdir(media);
      const source = join(media, "clip.webm");
      const run = promisify(execFile);
      await run("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=s=320x180:d=3:r=30",
        "-f",
        "lavfi",
        "-i",
        "sine=f=440:d=3",
        "-c:v",
        "libvpx-vp9",
        "-deadline",
        "realtime",
        "-c:a",
        "libopus",
        "-shortest",
        source,
      ]);
      for (const preset of ["youtube", "tiktok"] as const) {
        const builder = new ProjectBuilder(`real-${preset}`);
        builder.withAsset(
          MEDIA_FIXTURES.youtubeImage,
          videoAsset("clip", pathToFileURL(source).href),
        );
        builder.withTrack("video", { id: "v" });
        builder.withTrack("caption", { id: "c" });
        builder.withClip("v", "clip", {
          id: "shot",
          timelineStartUs: 0,
          timelineDurationUs: 2 * S,
          sourceStartUs: 500_000,
          sourceDurationUs: 2 * S,
          gain: 1,
        });
        builder.withClip("c", null, {
          id: "cap",
          timelineStartUs: 0,
          timelineDurationUs: S,
          generatedContent: {
            type: "caption",
            text: "Halves, quarters: {tricky} \\ text",
            style: STYLE,
          },
        });
        let snapshot = builder.build() as ProjectSnapshotV1;
        if (preset === "tiktok") {
          snapshot = {
            ...snapshot,
            variants: {
              [snapshot.activeVariantId]: {
                ...snapshot.variants[snapshot.activeVariantId]!,
                aspectRatio: "9:16",
                safeZonePreset: "tiktok",
              },
            },
          };
        }
        const renders = join(root, "renders");
        const output = join(renders, `${preset}.mp4`);
        const graph = compileRenderGraph(snapshot, {
          preset: {
            ...EXPORT_PRESETS[preset],
            video: { ...EXPORT_PRESETS[preset].video, speed: "ultrafast" },
          },
          outputPath: output,
          renderRoot: renders,
        });
        const plan = buildFfmpegPlan(graph, {
          scriptPath: (index) => join(root, "tmp", `captions-${String(index)}.ass`),
        });
        for (const script of plan.scripts) {
          await mkdir(dirname(script.path), { recursive: true });
          await writeFile(script.path, script.content);
        }
        await mkdir(renders, { recursive: true });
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
          "-show_entries",
          "stream=codec_name,width,height,pix_fmt,sample_rate,channels:format=duration",
          "-of",
          "json",
          output,
        ]);
        const probe = JSON.parse(stdout) as {
          streams: Record<string, unknown>[];
          format: { duration: string };
        };
        const [width, height] = preset === "youtube" ? [1920, 1080] : [1080, 1920];
        expect(probe.streams).toEqual([
          expect.objectContaining({ codec_name: "h264", width, height, pix_fmt: "yuv420p" }),
          expect.objectContaining({ codec_name: "aac", sample_rate: "48000", channels: 2 }),
        ]);
        expect(Math.abs(Number(probe.format.duration) - 2)).toBeLessThan(0.1);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});

describe("RenderGraphSchema", () => {
  it("accepts compiled graphs after a JSON round trip and rejects altered ones", async () => {
    const { RenderGraphSchema } = await import("./schema.js");
    const graph = JSON.parse(JSON.stringify(compile(lesson()))) as RenderGraph;
    expect(RenderGraphSchema.parse(graph)).toEqual(graph);
    const tampered = {
      ...graph,
      nodes: [...graph.nodes, { id: "x", type: "shell", command: "rm" }],
    };
    expect(RenderGraphSchema.safeParse(tampered).success).toBe(false);
    const remote = {
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.type === "source" ? { ...node, uri: "http://example.com/a.mp4" } : node,
      ),
    };
    expect(RenderGraphSchema.safeParse(remote).success).toBe(false);
  });
});
