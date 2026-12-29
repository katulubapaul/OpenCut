import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { ProjectSnapshotV1, SourceAssetV1, TransitionV1 } from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { describe, expect, it } from "vitest";

import { compileRenderGraph } from "./compile.js";
import { RENDER_GRAPH_ISSUE_CODES as CODES } from "./errors.js";
import { buildFfmpegPlan } from "./ffmpeg-plan.js";
import type { RenderGraph, RenderNode } from "./graph.js";
import { EXPORT_PRESETS } from "./presets.js";
import { RenderGraphSchema } from "./schema.js";
import { validateRenderGraph } from "./validate.js";

const S = 1_000_000;
const ROOT = "/data/projects/p1/renders";

function video(id: string, uri: string): Partial<SourceAssetV1> {
  return {
    id,
    kind: "video",
    sourceUri: uri,
    probe: {
      format: "matroska,webm",
      durationUs: 4 * S,
      sizeBytes: 1_000,
      streams: [
        {
          index: 0,
          kind: "video",
          codec: "vp9",
          durationUs: 4 * S,
          width: 320,
          height: 180,
          frameRate: 30,
          sampleRate: null,
          channels: null,
        },
        {
          index: 1,
          kind: "audio",
          codec: "opus",
          durationUs: 4 * S,
          width: null,
          height: null,
          frameRate: null,
          sampleRate: 48_000,
          channels: 2,
        },
      ],
    },
  };
}

const cut: TransitionV1 = {
  id: "t1",
  kind: "wipe_left",
  fromClipId: "a",
  toClipId: "b",
  durationUs: S,
  easing: "linear",
  audioCrossfade: true,
};

/**
 * Clip "a" (red) plays 0-1 s from source 1 s, clip "b" (blue) 1-2 s from source 1 s, on the
 * video Track; both files are 4 s long, so each has Handles on both sides. A graphic Track
 * above holds a title.
 */
function project(
  transitions: readonly TransitionV1[],
  uris = { red: "file:///media/red.webm", blue: "file:///media/blue.webm" },
): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("transitions");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, video("red", uris.red));
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, video("blue", uris.blue));
  builder.withTrack("video", { id: "v", order: 0 });
  builder.withTrack("graphic", { id: "g", order: 1 });
  builder.withClip("v", "red", {
    id: "a",
    timelineStartUs: 0,
    timelineDurationUs: S,
    sourceStartUs: S,
    sourceDurationUs: S,
    gain: 1,
  });
  builder.withClip("v", "blue", {
    id: "b",
    timelineStartUs: S,
    timelineDurationUs: S,
    sourceStartUs: S,
    sourceDurationUs: S,
    gain: 1,
  });
  builder.withClip("g", null, {
    id: "title",
    timelineStartUs: 0,
    timelineDurationUs: S,
    generatedContent: {
      type: "text",
      text: "Hello",
      style: {
        fontFamily: "sans-serif",
        fontSizePx: 40,
        color: "#ffffff",
        backgroundColor: null,
        align: "center",
      },
    },
  });
  const snapshot = builder.build() as ProjectSnapshotV1;
  const variant = snapshot.variants[snapshot.activeVariantId];
  if (variant === undefined) throw new Error("No variant");
  snapshot.variants[snapshot.activeVariantId] = {
    ...variant,
    tracks: variant.tracks.map((track) => ({
      ...track,
      transitions: transitions.filter((transition) =>
        track.clips.some(
          (clip) => clip.id === transition.fromClipId || clip.id === transition.toClipId,
        ),
      ),
    })),
  };
  return snapshot;
}

const compile = (snapshot: ProjectSnapshotV1) =>
  compileRenderGraph(snapshot, {
    preset: "youtube",
    outputPath: `${ROOT}/t.mp4`,
    renderRoot: ROOT,
  });

function nodeOf(graph: RenderGraph, id: string): RenderNode {
  const node = graph.nodes.find((item) => item.id === id);
  if (node === undefined) throw new Error(`No node ${id}`);
  return node;
}

describe("compiling Transitions", () => {
  it("blends both Clips over the window, drawing each alone outside it", () => {
    const graph = compile(project([cut]));
    expect(nodeOf(graph, "overlay:a")).toMatchObject({ startUs: 0, endUs: 500_000 });
    expect(nodeOf(graph, "overlay:b")).toMatchObject({ startUs: 1_500_000, endUs: 2 * S });
    expect(nodeOf(graph, "transition:t1")).toEqual({
      id: "transition:t1",
      type: "transition",
      base: "overlay:b",
      transitionId: "t1",
      xfade: "wipeleft",
      easing: "linear",
      from: "side:t1:from",
      to: "side:t1:to",
      background: "black",
      startUs: 500_000,
      endUs: 1_500_000,
    });
    // Both sides read into their Clip's Handles.
    expect(nodeOf(graph, "side-trim:t1:from")).toMatchObject({
      input: "source:a",
      sourceStartUs: 1_500_000,
      sourceDurationUs: S,
      timelineStartUs: 500_000,
    });
    expect(nodeOf(graph, "side-trim:t1:to")).toMatchObject({
      input: "source:b",
      sourceStartUs: 500_000,
      sourceDurationUs: S,
      timelineStartUs: 500_000,
    });
    // The title on the Track above is drawn after (over) the Transition.
    const order = graph.nodes.map((node) => node.id);
    expect(order.indexOf("text:0")).toBeGreaterThan(order.indexOf("transition:t1"));
    expect(validateRenderGraph(graph, { renderRoot: ROOT })).toEqual([]);
  });

  it("crossfades sound into the Handles, or cuts it when the crossfade is off", () => {
    const graph = compile(project([cut]));
    expect(nodeOf(graph, "audio:a")).toMatchObject({
      input: "trim:a:audio",
      delayUs: 0,
      fades: [{ type: "out", startUs: 500_000, durationUs: S }],
    });
    expect(nodeOf(graph, "trim:a:audio")).toMatchObject({
      sourceStartUs: S,
      sourceDurationUs: 1_500_000,
      timelineDurationUs: 1_500_000,
    });
    expect(nodeOf(graph, "audio:b")).toMatchObject({
      input: "trim:b:audio",
      delayUs: 500_000,
      fades: [{ type: "in", startUs: 500_000, durationUs: S }],
    });

    const hard = compile(project([{ ...cut, audioCrossfade: false }]));
    expect(nodeOf(hard, "audio:a")).toMatchObject({ input: "trim:a", delayUs: 0, fades: [] });
    expect(nodeOf(hard, "audio:b")).toMatchObject({ input: "trim:b", delayUs: S, fades: [] });
  });

  it("fades in from black on the bottom Track, also when a Clip is all Transition", () => {
    const fadeIn: TransitionV1 = {
      ...cut,
      id: "in",
      kind: "fade",
      fromClipId: null,
      toClipId: "a",
      durationUs: 500_000,
    };
    const graph = compile(project([fadeIn, cut]));
    expect(nodeOf(graph, "transition:in")).toMatchObject({
      from: null,
      to: "side:in:to",
      background: "black",
      startUs: 0,
      endUs: 500_000,
    });
    // Clip "a" is covered by its two Transitions, so it is never drawn alone.
    expect(graph.nodes.some((node) => node.id === "overlay:a")).toBe(false);
    expect(nodeOf(graph, "audio:a")).toMatchObject({
      fades: [
        { type: "in", startUs: 0, durationUs: 500_000 },
        { type: "out", startUs: 500_000, durationUs: S },
      ],
    });
  });

  it("leaves Transitions of text to the text renderer for now", () => {
    const titleOut: TransitionV1 = { ...cut, id: "tt", fromClipId: "title", toClipId: null };
    const graph = compile(project([titleOut]));
    expect(graph.nodes.some((node) => node.type === "transition")).toBe(false);
    expect(nodeOf(graph, "text:0")).toMatchObject({
      items: [expect.objectContaining({ clipId: "title", startUs: 0, endUs: S })],
    });
  });

  it("round-trips through the schema and rejects effects outside the catalogue", () => {
    const graph = JSON.parse(JSON.stringify(compile(project([cut])))) as RenderGraph;
    expect(RenderGraphSchema.parse(graph)).toEqual(graph);
    const injected = {
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.type === "transition" ? { ...node, xfade: "fade:expr=1" } : node,
      ),
    };
    expect(RenderGraphSchema.safeParse(injected).success).toBe(false);
    const unknown = {
      ...graph,
      nodes: graph.nodes.map((node) =>
        node.type === "transition" ? { ...node, xfade: "sparkle" } : node,
      ),
    };
    expect(validateRenderGraph(unknown, { renderRoot: ROOT }).map((issue) => issue.code)).toEqual([
      CODES.transition,
    ]);
  });
});

describe("FFmpeg plan for Transitions", () => {
  const plan = (snapshot: ProjectSnapshotV1) =>
    buildFfmpegPlan(compile(snapshot), {
      scriptPath: (index) => `/tmp/job/${String(index)}.ass`,
    }).filterComplex.split(";");

  it("uses one xfade for linear easing, placed where the first frame lies", () => {
    // 30 fps: the window 0.51-1.49 s starts between frames, so its first frame (16, at
    // 0.5333 s) is 23333 us into it.
    const filters = plan(project([{ ...cut, durationUs: 980_000 }]));
    const xfades = filters.filter((filter) => filter.includes("xfade="));
    expect(xfades).toEqual([
      "[T0a][T0b]xfade=transition=wipeleft:duration=980000us:offset=-23333us[T0x]",
    ]);
    expect(filters).toContain("[T0x]settb=1/30,setpts=N+16,format=rgba[T0]");
    // Each side is the canvas background with the Clip over it, for the 29 window frames.
    expect(filters).toContain("color=c=black:s=1920x1080:r=30,trim=end_frame=29,format=rgba[T0ac]");
    expect(filters.find((filter) => filter.endsWith("[T0al]"))).toMatch(
      /^\[\d+:v\]trim=start=0,setpts=\(PTS-STARTPTS\)\*1\.000000-0\.023333\/TB,fps=30,/,
    );
    expect(filters).toContain(
      "[overlay_b][T0]overlay=x=0:y=0:eof_action=pass:enable='gte(t,0.510000)*lt(t,1.490000)'[transition_t1]",
    );
  });

  it("gives each frame its own xfade for other easings", () => {
    const filters = plan(project([{ ...cut, easing: "ease_in" }]));
    const xfades = filters.filter((filter) => filter.includes("xfade="));
    expect(xfades).toHaveLength(30);
    // Frame 15 of the window, at 1 s: linear progress 0.5, eased 0.125.
    expect(xfades[15]).toBe(
      "[T0p15][T0q15]xfade=transition=wipeleft:duration=1000000us:offset=-125000us[T0x15]",
    );
    expect(filters).toContain("[T0a14]trim=start_frame=14:end_frame=15[T0p14]");
    expect(filters.find((filter) => filter.includes("concat="))).toMatch(
      /concat=n=30:v=1:a=0,settb=1\/30,setpts=N\+15,format=rgba\[T0\]$/,
    );
  });

  it("fades sound linearly", () => {
    const filters = plan(project([cut]));
    expect(filters.find((filter) => filter.endsWith("[audio_b]"))).toContain(
      "asetpts=PTS-STARTPTS+0.500000/TB,aresample=48000:async=1:first_pts=0,aformat=sample_fmts=fltp:channel_layouts=stereo,afade=t=in:st=500000us:d=1000000us:curve=tri,volume=1.000000",
    );
  });
});

const run = promisify(execFile);
const ffmpeg = await run("ffmpeg", ["-hide_banner", "-version"]).then(
  () => true,
  () => false,
);

describe.skipIf(!ffmpeg)("exporting Transitions with real FFmpeg", () => {
  /** Renders `transitions` between a red Clip with a 440 Hz tone and a blue one at 660 Hz. */
  async function render(root: string, transitions: readonly TransitionV1[]) {
    const media = join(root, "media");
    await mkdir(media, { recursive: true });
    const sources: Record<string, string> = {};
    for (const [name, frequency] of [
      ["red", 440],
      ["blue", 660],
    ] as const) {
      const path = join(media, `${name}.webm`);
      await run("ffmpeg", [
        ...["-hide_banner", "-loglevel", "error", "-y"],
        ...["-f", "lavfi", "-i", `color=c=${name}:s=320x180:r=30:d=4`],
        ...["-f", "lavfi", "-i", `sine=f=${String(frequency)}:d=4`],
        ...["-c:v", "libvpx-vp9", "-deadline", "realtime", "-c:a", "libopus", "-shortest", path],
      ]);
      sources[name] = pathToFileURL(path).href;
    }
    const renders = join(root, "renders");
    await mkdir(renders, { recursive: true });
    const output = join(renders, "out.mp4");
    const snapshot = project(transitions, { red: sources["red"]!, blue: sources["blue"]! });
    const variant = snapshot.variants[snapshot.activeVariantId]!;
    // Without the title, so the picture is only the two Clips.
    snapshot.variants[snapshot.activeVariantId] = {
      ...variant,
      tracks: variant.tracks.filter((track) => track.id === "v"),
    };
    const graph = compileRenderGraph(snapshot, {
      preset: {
        ...EXPORT_PRESETS.youtube,
        video: { ...EXPORT_PRESETS.youtube.video, speed: "ultrafast", crf: 12 },
      },
      outputPath: output,
      renderRoot: renders,
    });
    const plan = buildFfmpegPlan(graph, {
      scriptPath: (index) => join(root, `${String(index)}.ass`),
    });
    await run("ffmpeg", [
      ...["-hide_banner", "-loglevel", "error", "-y"],
      ...plan.inputs.flatMap((input) => [...input.options, "-i", input.path]),
      ...["-filter_complex", plan.filterComplex, ...plan.outputOptions, plan.outputPath],
    ]);
    return output;
  }

  /** The middle row of frame `index`, as RGB bytes. */
  async function middleRow(path: string, index: number): Promise<Buffer> {
    const { stdout } = await run(
      "ffmpeg",
      [
        ...["-hide_banner", "-loglevel", "error", "-i", path],
        ...["-vf", `select=eq(n\\,${String(index)}),crop=1920:2:0:540`, "-frames:v", "1"],
        ...["-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
      ],
      { encoding: "buffer", maxBuffer: 1 << 24 },
    );
    return stdout.subarray(0, 1920 * 3);
  }

  /** Root mean square of the left channel between `fromS` and `toS`. */
  async function loudness(path: string, fromS: number, toS: number): Promise<number> {
    const { stdout } = await run(
      "ffmpeg",
      [
        ...["-hide_banner", "-loglevel", "error", "-i", path, "-vn"],
        ...["-af", `atrim=${String(fromS)}:${String(toS)}`, "-ac", "1", "-f", "f32le", "-"],
      ],
      { encoding: "buffer", maxBuffer: 1 << 24 },
    );
    const samples = new Float32Array(stdout.buffer, stdout.byteOffset, stdout.length / 4);
    let sum = 0;
    for (const sample of samples) sum += sample * sample;
    return Math.sqrt(sum / samples.length);
  }

  const redPixels = (row: Buffer) => {
    let count = 0;
    for (let x = 0; x < row.length / 3; x += 1) {
      if (row[x * 3]! > 128 && row[x * 3 + 2]! < 128) count += 1;
    }
    return count;
  };

  it("wipes at the eased position of each frame and crossfades the sound", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencut-transitions-"));
    try {
      const output = await render(root, [
        {
          ...cut,
          kind: "fade",
          id: "in",
          fromClipId: null,
          toClipId: "a",
          durationUs: 500_000,
          easing: "ease_in",
        },
        cut,
      ]);
      // Fade in from black with ease in: red = 255 * (t / 0.5)^3 at frame t * 30.
      for (const frame of [6, 9, 12]) {
        const eased = (frame / 30 / 0.5) ** 3;
        const row = await middleRow(output, frame);
        expect(Math.abs(row[960 * 3]! - 255 * eased)).toBeLessThan(6);
      }
      // Wipe left from 0.5 s to 1.5 s: xfade keeps A left of x = W * P, P = 1 - progress.
      for (const frame of [18, 30, 42]) {
        const progress = (frame / 30 - 0.5) / 1;
        const edge = Math.trunc(1920 * Math.fround(1 - progress)) + 1;
        expect(Math.abs(redPixels(await middleRow(output, frame)) - edge)).toBeLessThanOrEqual(4);
      }
      // Sound: B alone after the Transition is the reference. The fade in is at half
      // gain at 0.25 s, and the crossfade sums two tones at half gain at 1 s (-3 dB).
      const reference = await loudness(output, 1.6, 1.9);
      expect((await loudness(output, 0.2, 0.3)) / reference).toBeCloseTo(0.5, 1);
      expect((await loudness(output, 0.95, 1.05)) / reference).toBeCloseTo(Math.SQRT1_2, 1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});
