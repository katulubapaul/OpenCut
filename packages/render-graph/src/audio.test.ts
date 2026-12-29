import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { ClipV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { describe, expect, it } from "vitest";

import { compileRenderGraph } from "./compile.js";
import { buildFfmpegPlan } from "./ffmpeg-plan.js";
import type { AudioNode } from "./graph.js";
import { EXPORT_PRESETS } from "./presets.js";
import { RenderGraphSchema } from "./schema.js";

const S = 1_000_000;
const run = promisify(execFile);

/** A 3 s music file on an audio Track, with the given sound settings. */
function project(sourceUri: string, audio: Partial<ClipV1>): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("render-audio");
  builder.withAsset(MEDIA_FIXTURES.spokenAudio, {
    id: "music",
    sourceUri,
    probe: { ...MEDIA_FIXTURES.spokenAudio.expectedProbe, durationUs: 3 * S },
  });
  builder.withTrack("audio", { id: "a" });
  builder.withClip("a", "music", {
    id: "song",
    timelineStartUs: 0,
    timelineDurationUs: 3 * S,
    sourceStartUs: 0,
    sourceDurationUs: 3 * S,
    gain: 1,
    ...audio,
  });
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

function audioNodes(snapshot: ProjectSnapshotV1): AudioNode[] {
  return compile(snapshot).nodes.filter((node): node is AudioNode => node.type === "audio");
}

describe("clip sound in exports", () => {
  it("applies the clip's volume and fades, as the Preview plays them", () => {
    const snapshot = project("file:///media/music.wav", {
      gain: 0.5,
      fadeInUs: S,
      fadeOutUs: 500_000,
    });
    expect(audioNodes(snapshot)).toEqual([
      expect.objectContaining({
        gain: 0.5,
        fades: [
          { type: "in", startUs: 0, durationUs: S },
          { type: "out", startUs: 2_500_000, durationUs: 500_000 },
        ],
      }),
    ]);
    const graph = compile(snapshot);
    expect(RenderGraphSchema.parse(JSON.parse(JSON.stringify(graph)))).toEqual(graph);
    const filters = buildFfmpegPlan(graph, { scriptPath: () => "/tmp/x.ass" }).filterComplex;
    expect(filters).toContain(
      "afade=t=in:st=0us:d=1000000us:curve=tri,afade=t=out:st=2500000us:d=500000us:curve=tri,volume=0.500000",
    );
  });

  it("leaves muted clips out of the mix", () => {
    expect(audioNodes(project("file:///media/music.wav", { muted: true }))).toEqual([]);
  });
});

const ffmpeg = await run("ffmpeg", ["-hide_banner", "-version"]).then(
  () => true,
  () => false,
);

/** Mean loudness in dB of `durationS` seconds from `startS`. */
async function meanVolume(file: string, startS: number, durationS: number): Promise<number> {
  const { stderr } = await run("ffmpeg", [
    "-hide_banner",
    "-ss",
    String(startS),
    "-t",
    String(durationS),
    "-i",
    file,
    "-af",
    "volumedetect",
    "-f",
    "null",
    "-",
  ]);
  const match = /mean_volume: (-?[\d.]+|-inf) dB/.exec(stderr);
  if (match === null) throw new Error(`No volume in ${stderr}`);
  return match[1] === "-inf" ? -Infinity : Number(match[1]);
}

describe.skipIf(!ffmpeg)("clip sound with real FFmpeg", () => {
  it("halves the level at 50% and fades from and to silence", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencut-audio-"));
    try {
      const source = join(root, "music.wav");
      await run("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=f=440:d=3:sample_rate=48000",
        source,
      ]);
      const render = async (name: string, audio: Partial<ClipV1>) => {
        const output = join(root, `${name}.mp4`);
        const plan = buildFfmpegPlan(compile(project(pathToFileURL(source).href, audio), output), {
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
      const full = await render("full", {});
      const faded = await render("faded", { gain: 0.5, fadeInUs: S, fadeOutUs: S });
      const muted = await render("muted", { muted: true });

      const reference = await meanVolume(full, 1.3, 0.4);
      const middle = await meanVolume(faded, 1.3, 0.4);
      // 50% volume is 6 dB quieter.
      expect(middle - reference).toBeGreaterThan(-6.6);
      expect(middle - reference).toBeLessThan(-5.4);
      // The first and last tenth of a second are near silence.
      expect(await meanVolume(faded, 0, 0.1)).toBeLessThan(middle - 15);
      expect(await meanVolume(faded, 2.88, 0.1)).toBeLessThan(middle - 15);
      expect(await meanVolume(muted, 0, 3)).toBeLessThan(-80);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
