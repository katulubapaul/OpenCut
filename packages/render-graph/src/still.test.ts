import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { ProjectSnapshotV1, SourceAssetV1, TransitionV1 } from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { describe, expect, it } from "vitest";

import { compileRenderGraph } from "./compile.js";
import { RENDER_GRAPH_ISSUE_CODES as CODES, RenderGraphError } from "./errors.js";
import { buildFfmpegPlan } from "./ffmpeg-plan.js";
import type { EncodeNode, RenderGraph } from "./graph.js";
import { EXPORT_PRESETS } from "./presets.js";
import { RenderGraphSchema } from "./schema.js";
import { frameIndexAt, stillGraph } from "./segments.js";
import { validateRenderGraph } from "./validate.js";

const S = 1_000_000;
const ROOT = "/data/projects/p1/renders";

function video(id: string, uri: string): Partial<SourceAssetV1> {
  return {
    id,
    kind: "video",
    sourceUri: uri,
    probe: {
      format: "mov,mp4,m4a,3gp,3g2,mj2",
      durationUs: 4 * S,
      sizeBytes: 1_000,
      streams: [
        {
          index: 0,
          kind: "video",
          codec: "h264",
          durationUs: 4 * S,
          width: 640,
          height: 360,
          frameRate: 30,
          sampleRate: null,
          channels: null,
        },
      ],
    },
  };
}

const wipe: TransitionV1 = {
  id: "t1",
  kind: "wipe_left",
  fromClipId: "a",
  toClipId: "b",
  durationUs: S,
  easing: "ease_in_out",
  audioCrossfade: false,
};

/**
 * Clip "a" plays 0-2 s and clip "b" 2-4 s, with an eased wipe from 1.5 s to 2.5 s, and a
 * caption over the first 3 s. Both sources are moving test patterns, so every frame
 * differs from the next.
 */
function project(uris = { a: "file:///media/a.mp4", b: "file:///media/b.mp4" }) {
  const builder = new ProjectBuilder("still");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, video("a", uris.a));
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, video("b", uris.b));
  builder.withTrack("video", { id: "v", order: 0 });
  builder.withTrack("caption", { id: "c", order: 1 });
  builder.withClip("v", "a", {
    id: "a",
    timelineStartUs: 0,
    timelineDurationUs: 2 * S,
    sourceStartUs: 0,
    sourceDurationUs: 2 * S,
  });
  builder.withClip("v", "b", {
    id: "b",
    timelineStartUs: 2 * S,
    timelineDurationUs: 2 * S,
    sourceStartUs: S,
    sourceDurationUs: 2 * S,
  });
  builder.withClip("c", null, {
    id: "cap",
    timelineStartUs: 0,
    timelineDurationUs: 3 * S,
    generatedContent: {
      type: "caption",
      text: "Halves and quarters",
      style: {
        fontFamily: "sans-serif",
        fontSizePx: 48,
        color: "#ffffff",
        backgroundColor: "#203040",
        align: "center",
      },
    },
  });
  const snapshot = builder.build() as ProjectSnapshotV1;
  const variant = snapshot.variants[snapshot.activeVariantId]!;
  snapshot.variants[snapshot.activeVariantId] = {
    ...variant,
    tracks: variant.tracks.map((track) => ({
      ...track,
      transitions: track.id === "v" ? [wipe] : [],
    })),
  };
  return snapshot;
}

const encodeOf = (graph: RenderGraph) =>
  graph.nodes.find((node): node is EncodeNode => node.type === "encode")!;

describe("saving one frame as a picture", () => {
  const full = compileRenderGraph(project(), {
    preset: "youtube",
    outputPath: `${ROOT}/out.mp4`,
    renderRoot: ROOT,
  });

  it("picks the frame shown at a time, and the last frame for times past the end", () => {
    expect(frameIndexAt(0, 4 * S, 30)).toBe(0);
    // Frame 31 starts at 1.0333… s.
    expect(frameIndexAt(1_033_300, 4 * S, 30)).toBe(30);
    expect(frameIndexAt(1_033_333, 4 * S, 30)).toBe(31);
    expect(frameIndexAt(1_066_600, 4 * S, 30)).toBe(31);
    expect(frameIndexAt(1_066_666, 4 * S, 30)).toBe(32);
    expect(frameIndexAt(4 * S, 4 * S, 30)).toBe(119);
    expect(frameIndexAt(99 * S, 4 * S, 30)).toBe(119);
  });

  it("renders the whole seconds around the frame", () => {
    const still = stillGraph(full, 3_250_000, `${ROOT}/frame.png`);
    expect(still.durationUs).toBe(S);
    // Frame 97 is at 3.2333 s: 0.2333 s into the part that starts at 3 s.
    expect(encodeOf(still)).toMatchObject({
      outputPath: `${ROOT}/frame.png`,
      still: { atUs: 233_333 },
    });
    expect(still.nodes.some((node) => node.type === "transition")).toBe(false);
    expect(validateRenderGraph(still, { renderRoot: ROOT })).toEqual([]);
    expect(RenderGraphSchema.parse(still)).toEqual(still);
  });

  it("widens the part to the whole Transition the frame is in", () => {
    const still = stillGraph(full, 2_400_000, `${ROOT}/frame.png`);
    // The wipe runs 1.5-2.5 s, so the part is 1-3 s.
    expect(still.durationUs).toBe(2 * S);
    expect(encodeOf(still).still).toEqual({ atUs: S + 400_000 });
    expect(still.nodes.find((node) => node.type === "transition")).toMatchObject({
      startUs: 500_000,
      endUs: 1_500_000,
    });
  });

  it("writes one full-colour PNG frame with no sound", () => {
    const still = compileRenderGraph(project(), {
      preset: "youtube",
      outputPath: `${ROOT}/frame.png`,
      renderRoot: ROOT,
      stillAtUs: 500_000,
    });
    const plan = buildFfmpegPlan(still, { scriptPath: () => `${ROOT}/c.ass` });
    expect(plan.outputOptions).toEqual([
      ...["-map", "[vout]", "-frames:v", "1", "-c:v", "png", "-update", "1", "-f", "image2"],
    ]);
    expect(plan.filterComplex).toContain(
      "trim=start_frame=15:end_frame=16,format=rgb24,setsar=1[vout]",
    );
    expect(plan.filterComplex).not.toContain("amix");
    expect(plan.filterComplex).not.toContain("anullsrc");
    expect(plan.outputPath).toBe(`${ROOT}/frame.png`);
  });

  it("requires a .png file for a still and an .mp4 for a video", () => {
    const still = stillGraph(full, 0, `${ROOT}/frame.mp4`);
    expect(validateRenderGraph(still, { renderRoot: ROOT }).map((issue) => issue.message)).toEqual([
      "The export must be a .png file inside the project's export folder.",
    ]);
    const video = {
      ...full,
      nodes: full.nodes.map((node) =>
        node.type === "encode" ? { ...node, outputPath: `${ROOT}/x.png` } : node,
      ),
    };
    expect(validateRenderGraph(video, { renderRoot: ROOT }).map((issue) => issue.message)).toEqual([
      "The export must be an .mp4 file inside the project's export folder.",
    ]);
  });

  it("reports an empty timeline, not a wrong file type", () => {
    const empty = new ProjectBuilder("empty").build() as ProjectSnapshotV1;
    let error: unknown;
    try {
      compileRenderGraph(empty, {
        preset: "youtube",
        outputPath: `${ROOT}/frame.png`,
        renderRoot: ROOT,
        stillAtUs: 0,
      });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(RenderGraphError);
    expect(new Set((error as RenderGraphError).issues.map((issue) => issue.code))).toEqual(
      new Set([CODES.emptyTimeline]),
    );
  });
});

const run = promisify(execFile);
const ffmpeg = await run("ffmpeg", ["-hide_banner", "-version"]).then(
  () => true,
  () => false,
);

describe.skipIf(!ffmpeg)("saving a frame with real FFmpeg", () => {
  async function execute(graph: RenderGraph, root: string, name: string) {
    const plan = buildFfmpegPlan(graph, {
      scriptPath: (index) => join(root, "scripts", `${name}-${String(index)}.ass`),
    });
    for (const script of plan.scripts) {
      await mkdir(dirname(script.path), { recursive: true });
      await writeFile(script.path, script.content);
    }
    await run("ffmpeg", [
      ...["-hide_banner", "-loglevel", "error", "-y"],
      ...plan.inputs.flatMap((input) => [...input.options, "-i", input.path]),
      ...["-filter_complex", plan.filterComplex, ...plan.outputOptions, plan.outputPath],
    ]);
  }

  /** Frame `index` of a video (or the only frame of a picture), as 480x270 RGB bytes. */
  async function pixels(path: string, index = 0): Promise<Buffer> {
    const { stdout } = await run(
      "ffmpeg",
      [
        ...["-hide_banner", "-loglevel", "error", "-i", path],
        ...["-vf", `select=eq(n\\,${String(index)}),scale=480:270:flags=area`, "-frames:v", "1"],
        ...["-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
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

  it("saves exactly the frame the export shows, in and out of a Transition", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencut-still-"));
    try {
      const media = join(root, "media");
      await mkdir(media, { recursive: true });
      const uris: Record<string, string> = {};
      // Every frame of these differs clearly from the next: the stripes move and the
      // blue level changes each frame.
      for (const [name, pattern] of [
        ["a", "r='mod(X*2+N*9,256)':g='mod(Y*2+N*5,256)':b='mod(N*13,256)'"],
        ["b", "r='mod(N*11,256)':g='mod(X+Y+N*7,256)':b='mod(Y*3+N*9,256)'"],
      ] as const) {
        const path = join(media, `${name}.mp4`);
        await run("ffmpeg", [
          ...["-hide_banner", "-loglevel", "error", "-y"],
          ...["-f", "lavfi", "-i", `nullsrc=s=640x360:r=30:d=4,format=rgb24,geq=${pattern}`],
          ...["-c:v", "libx264", "-preset", "ultrafast", "-crf", "12", "-pix_fmt", "yuv420p", path],
        ]);
        uris[name] = pathToFileURL(path).href;
      }
      const renders = join(root, "renders");
      await mkdir(renders, { recursive: true });
      const snapshot = project({ a: uris["a"]!, b: uris["b"]! });
      const preset = {
        ...EXPORT_PRESETS.youtube,
        video: { ...EXPORT_PRESETS.youtube.video, speed: "ultrafast" as const, crf: 10 },
      };
      const output = join(renders, "out.mp4");
      await execute(
        compileRenderGraph(snapshot, { preset, outputPath: output, renderRoot: renders }),
        root,
        "video",
      );

      // Before the wipe, inside it (eased, per-frame progress), after the caption, the last.
      for (const frame of [10, 52, 61, 100, 119]) {
        const picture = join(renders, `frame-${String(frame)}.png`);
        const graph = compileRenderGraph(snapshot, {
          preset,
          outputPath: picture,
          renderRoot: renders,
          stillAtUs: Math.round((frame * S) / 30) + 10_000,
        });
        await execute(graph, root, `frame-${String(frame)}`);
        const { stdout } = await run("ffprobe", [
          ...["-v", "error", "-show_entries", "stream=codec_name,width,height"],
          ...["-of", "csv=p=0", picture],
        ]);
        expect(stdout.trim()).toBe("png,1920,1080");
        const still = await pixels(picture);
        const same = difference(still, await pixels(output, frame));
        const neighbour = difference(still, await pixels(output, frame === 119 ? 118 : frame + 1));
        // The export is lossy, so the same frame differs a little; the next differs more.
        expect(same, `frame ${String(frame)}`).toBeLessThan(2);
        expect(neighbour, `frame ${String(frame)}`).toBeGreaterThan(same * 2);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 240_000);
});
