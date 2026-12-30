import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { describe, expect, it } from "vitest";

import { compileRenderGraph } from "./compile.js";
import { RENDER_GRAPH_ISSUE_CODES as CODES, RenderGraphError } from "./errors.js";
import { atempoChain, buildFfmpegPlan } from "./ffmpeg-plan.js";
import { EXPORT_PRESETS } from "./presets.js";

const S = 1_000_000;
const run = promisify(execFile);

/** A 10 s video with a 440 Hz tone, played from source 1 s for `sourceUs` at `speed`. */
function project(uri: string, sourceUs: number, speed: number): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("render-speed");
  const probe = MEDIA_FIXTURES.youtubeImage.expectedProbe;
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "clip",
    kind: "video",
    sourceUri: uri,
    probe: {
      ...probe,
      durationUs: 10 * S,
      streams: [
        { ...probe.streams[0]!, width: 320, height: 180, frameRate: 30, durationUs: 10 * S },
        {
          index: 1,
          kind: "audio",
          codec: "aac",
          durationUs: 10 * S,
          width: null,
          height: null,
          frameRate: null,
          sampleRate: 48_000,
          channels: 1,
        },
      ],
    },
  } as Partial<SourceAssetV1>);
  builder.withTrack("video", { id: "v" });
  builder.withClip("v", "clip", {
    id: "shot",
    timelineStartUs: 0,
    timelineDurationUs: Math.round(sourceUs / speed),
    sourceStartUs: S,
    sourceDurationUs: sourceUs,
    gain: 1,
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

describe("clip speed in exports", () => {
  it("keeps pitch with atempo, in steps of 0.5 below half speed", () => {
    expect(atempoChain(1)).toEqual([]);
    expect(atempoChain(2)).toEqual(["atempo=2.000000"]);
    expect(atempoChain(4)).toEqual(["atempo=4.000000"]);
    expect(atempoChain(0.5)).toEqual(["atempo=0.500000"]);
    expect(atempoChain(0.25)).toEqual(["atempo=0.5", "atempo=0.500000"]);
    expect(atempoChain(0.3)).toEqual(["atempo=0.5", "atempo=0.600000"]);
  });

  it("exports 25% to 400% and refuses speeds outside it", () => {
    for (const speed of [0.25, 0.5, 2, 4]) {
      expect(() => compile(project("file:///media/clip.mp4", 2 * S, speed))).not.toThrow();
    }
    try {
      compile(project("file:///media/clip.mp4", 2 * S, 8));
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(RenderGraphError);
      expect((error as RenderGraphError).issues.map((issue) => issue.code)).toContain(
        CODES.speedUnsupported,
      );
    }
  });
});

const ffmpeg = await run("ffmpeg", ["-hide_banner", "-version"]).then(
  () => true,
  () => false,
);

/** The loudest frequency of the output's sound, in Hz, from FFmpeg's zero crossings. */
async function toneHz(file: string): Promise<number> {
  const { stdout } = await run(
    "ffmpeg",
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-ss",
      "0.3",
      "-t",
      "0.5",
      "-i",
      file,
      "-ac",
      "1",
      "-ar",
      "48000",
      "-f",
      "f32le",
      "-",
    ],
    { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 },
  );
  const samples = new Float32Array(stdout.buffer, stdout.byteOffset, stdout.byteLength / 4);
  let crossings = 0;
  for (let index = 1; index < samples.length; index += 1) {
    if ((samples[index - 1] ?? 0) < 0 && (samples[index] ?? 0) >= 0) crossings += 1;
  }
  return crossings / (samples.length / 48_000);
}

describe.skipIf(!ffmpeg)("clip speed with real FFmpeg", () => {
  it("renders 200% and 25% at the right length, with the tone at the same pitch", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencut-speed-"));
    try {
      const source = join(root, "clip.mp4");
      await run("ffmpeg", [
        "-hide_banner",
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=s=320x180:d=10:r=30",
        "-f",
        "lavfi",
        "-i",
        "sine=f=440:d=10:sample_rate=48000",
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-c:a",
        "aac",
        "-shortest",
        source,
      ]);
      for (const [name, sourceUs, speed, lengthS] of [
        ["fast", 4 * S, 2, 2],
        ["slow", S, 0.25, 4],
      ] as const) {
        const output = join(root, `${name}.mp4`);
        const plan = buildFfmpegPlan(
          compile(project(pathToFileURL(source).href, sourceUs, speed), output),
          {
            scriptPath: (index) => join(root, `captions-${String(index)}.ass`),
          },
        );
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
          "format=duration",
          "-of",
          "csv=p=0",
          output,
        ]);
        expect(Math.abs(Number(stdout.trim()) - lengthS)).toBeLessThan(0.1);
        expect(Math.abs((await toneHz(output)) - 440)).toBeLessThan(15);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 90_000);
});
