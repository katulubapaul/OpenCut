import type {
  ClipAnimationV1,
  ClipV1,
  ProjectSnapshotV1,
  SourceAssetV1,
  TransitionV1,
} from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { DEFAULT_TEXT_STYLE } from "@opencut/text-render";
import { describe, expect, it } from "vitest";

import { compileRenderGraph } from "./compile.js";
import { RENDER_GRAPH_ISSUE_CODES as CODES, RenderGraphError } from "./errors.js";
import { buildFfmpegPlan } from "./ffmpeg-plan.js";
import type { RenderGraph, RenderNode } from "./graph.js";
import { RenderGraphSchema } from "./schema.js";

const S = 1_000_000;
const ROOT = "/data/projects/p1/renders";

const FADE: ClipAnimationV1 = {
  in: { preset: "fade", durationUs: 500_000, easing: "linear" },
  out: null,
  emphasis: null,
  keyframes: [],
};

function visual(id: string, kind: "image" | "video"): Partial<SourceAssetV1> {
  return {
    id,
    kind,
    sourceUri: `file:///media/${id}.${kind === "image" ? "png" : "webm"}`,
    probe: {
      format: kind === "image" ? "png_pipe" : "matroska,webm",
      durationUs: 10 * S,
      sizeBytes: 1,
      streams: [
        {
          index: 0,
          kind: "video",
          codec: kind === "image" ? "png" : "vp9",
          durationUs: 10 * S,
          width: 320,
          height: 180,
          frameRate: kind === "image" ? null : 30,
          sampleRate: null,
          channels: null,
        },
      ],
    },
  };
}

/**
 * A logo picture and a video on a graphic Track (0-2 s), and a title on another graphic
 * Track: "Plain" (no Text Style) 0-1 s, then Text Overlay "Styled" 1-3 s.
 */
function project(change: (clip: ClipV1) => ClipV1 = (clip) => clip): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("overlays");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, visual("logo", "image"));
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, visual("clip", "video"));
  builder.withTrack("graphic", { id: "g", order: 0 });
  builder.withTrack("graphic", { id: "titles", order: 1 });
  for (const id of ["logo", "clip"]) {
    builder.withClip("g", id, {
      id: `${id}-clip`,
      timelineStartUs: id === "logo" ? 0 : 2 * S,
      timelineDurationUs: 2 * S,
      sourceStartUs: 0,
      sourceDurationUs: 2 * S,
      gain: null,
    });
  }
  const style = {
    fontFamily: "sans-serif",
    fontSizePx: 40,
    color: "#ffffff",
    backgroundColor: null,
    align: "center" as const,
  };
  builder.withClip("titles", null, {
    id: "plain",
    timelineStartUs: 0,
    timelineDurationUs: S,
    generatedContent: { type: "text", text: "Plain", style },
  });
  builder.withClip("titles", null, {
    id: "styled",
    timelineStartUs: S,
    timelineDurationUs: 2 * S,
    generatedContent: { type: "text", text: "Styled", style, textStyle: DEFAULT_TEXT_STYLE },
  });
  const snapshot = builder.build() as ProjectSnapshotV1;
  const variant = snapshot.variants[snapshot.activeVariantId]!;
  snapshot.variants[snapshot.activeVariantId] = {
    ...variant,
    tracks: variant.tracks.map((track) => ({ ...track, clips: track.clips.map(change) })),
  };
  return snapshot;
}

const compile = (snapshot: ProjectSnapshotV1, fps = 30) =>
  compileRenderGraph(snapshot, {
    preset: {
      id: "youtube",
      name: "YouTube",
      aspectRatio: "16:9",
      width: 1920,
      height: 1080,
      fps,
      container: "mp4",
      video: {
        encoder: "libx264",
        profile: "high",
        pixelFormat: "yuv420p",
        crf: 20,
        speed: "medium",
        maxBitrateKbps: 16_000,
      },
      audio: { encoder: "aac", sampleRate: 48_000, channels: 2, bitrateKbps: 192 },
      summary: "1080p",
    },
    outputPath: `${ROOT}/o.mp4`,
    renderRoot: ROOT,
  });

function nodeOf(graph: RenderGraph, id: string): RenderNode {
  const node = graph.nodes.find((item) => item.id === id);
  if (node === undefined) throw new Error(`No node ${id}`);
  return node;
}

const animate = (ids: readonly string[], change: Partial<ClipV1>) => (clip: ClipV1) =>
  ids.includes(clip.id) ? { ...clip, ...change } : clip;

describe("compiling drawn overlays", () => {
  it("draws Text Overlays in the worker and leaves plain text to the caption renderer", () => {
    const graph = compile(project());
    expect(nodeOf(graph, "source:styled")).toMatchObject({
      type: "drawn",
      kind: "text",
      imageUri: null,
      firstFrame: 30,
      frameCount: 60,
      clip: { id: "styled", generatedContent: { text: "Styled" } },
    });
    expect(nodeOf(graph, "place:styled")).toMatchObject({
      crop: { x: 0, y: 0, width: 1920, height: 1080 },
      width: 1920,
      height: 1080,
      centerX: 960,
      centerY: 540,
    });
    expect(nodeOf(graph, "overlay:styled")).toMatchObject({ startUs: S, endUs: 3 * S });
    const text = graph.nodes.filter((node) => node.type === "text");
    expect(text.flatMap((node) => node.items.map((item) => item.clipId))).toEqual(["plain"]);
    // Pictures without animation or opacity stay plain sources.
    expect(nodeOf(graph, "source:logo-clip").type).toBe("source");
  });

  it("draws pictures with an animation or an opacity, and fades video by its opacity", () => {
    const graph = compile(project(animate(["logo-clip", "clip-clip"], { opacity: 0.4 })));
    expect(nodeOf(graph, "source:logo-clip")).toMatchObject({
      type: "drawn",
      kind: "image",
      imageUri: "file:///media/logo.png",
    });
    expect(nodeOf(graph, "source:clip-clip").type).toBe("source");
    expect(nodeOf(graph, "place:clip-clip")).toMatchObject({ opacity: 0.4 });
    const plan = buildFfmpegPlan(graph, {
      scriptPath: () => "/tmp/job/0.ass",
      drawnInput: (id) => ({ path: `/tmp/job/${id}.mkv`, still: id.includes("logo") }),
    });
    const filters = plan.filterComplex.split(";");
    expect(filters.find((filter) => filter.endsWith("[place_clip_clip]"))).toContain(
      "format=rgba,colorchannelmixer=aa=0.400000",
    );
    // A drawn overlay is the whole canvas already: no crop or scale.
    expect(filters.find((filter) => filter.endsWith("[place_styled]"))).toMatch(
      /^\[\d+:v\]trim=start=0,setpts=\(PTS-STARTPTS\)\*1\.000000\+1\.000000\/TB,fps=30,format=rgba\[place_styled\]$/,
    );
    // A still is looped for the Clip's duration.
    const logo = plan.inputs.find((input) => input.path.includes("logo"));
    expect(logo?.options).toEqual(["-loop", "1", "-framerate", "30", "-t", "2.000000"]);
    const styled = plan.inputs.find((input) => input.path.includes("styled"));
    expect(styled?.options).toEqual(["-ss", "0.000000", "-t", "2.000000"]);
  });

  it("refuses animated video overlays, which exports cannot draw yet", () => {
    try {
      compile(project(animate(["clip-clip"], { animation: FADE })));
      throw new Error("Expected an error");
    } catch (error) {
      expect(error).toBeInstanceOf(RenderGraphError);
      expect((error as RenderGraphError).issues.map((issue) => issue.code)).toEqual([
        CODES.overlayUnsupported,
      ]);
    }
  });

  it("draws a Text Overlay's Transitions, covering them in its frames", () => {
    const snapshot = project();
    const variant = snapshot.variants[snapshot.activeVariantId]!;
    const fadeOut: TransitionV1 = {
      id: "out",
      kind: "fade",
      fromClipId: "styled",
      toClipId: null,
      durationUs: 500_000,
      easing: "linear",
      audioCrossfade: false,
    };
    snapshot.variants[snapshot.activeVariantId] = {
      ...variant,
      tracks: variant.tracks.map((track) =>
        track.id === "titles" ? { ...track, transitions: [fadeOut] } : track,
      ),
    };
    const graph = compile(snapshot);
    expect(nodeOf(graph, "transition:out")).toMatchObject({
      from: "side:out:from",
      background: "transparent",
      startUs: 2_500_000,
      endUs: 3 * S,
    });
    expect(nodeOf(graph, "side-trim:out:from")).toMatchObject({
      input: "source:styled",
      sourceStartUs: 1_500_000,
      sourceDurationUs: 500_000,
    });
    expect(nodeOf(graph, "overlay:styled")).toMatchObject({ startUs: S, endUs: 2_500_000 });
  });

  it("aligns drawn frames to the frame grid and round-trips through the schema", () => {
    const graph = compile(
      project((clip) =>
        clip.id === "styled" ? { ...clip, timelineStartUs: 1_010_000, animation: FADE } : clip,
      ),
      25,
    );
    // 1.01 s at 25 fps is in frame 25 (1.00 s); the Clip ends at 3.01 s, in frame 75.
    expect(nodeOf(graph, "source:styled")).toMatchObject({ firstFrame: 25, frameCount: 51 });
    expect(nodeOf(graph, "trim:styled")).toMatchObject({ sourceStartUs: 10_000 });
    const json = JSON.parse(JSON.stringify(graph)) as RenderGraph;
    expect(RenderGraphSchema.parse(json)).toEqual(json);
    expect(() => buildFfmpegPlan(graph, { scriptPath: () => "/tmp/0.ass" })).toThrow(
      "was not drawn",
    );
  });
});
