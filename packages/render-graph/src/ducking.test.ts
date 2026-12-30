import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import {
  duckingGainAt,
  speechRanges,
  type DuckingV1,
  type ProjectSnapshotV1,
} from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { describe, expect, it } from "vitest";

import { compileRenderGraph } from "./compile.js";
import { buildFfmpegPlan, duckingVolume } from "./ffmpeg-plan.js";
import type { AudioNode } from "./graph.js";
import { EXPORT_PRESETS } from "./presets.js";
import { RenderGraphSchema } from "./schema.js";

const S = 1_000_000;
const run = promisify(execFile);

const DUCKING: DuckingV1 = { musicTrackIds: ["music"], level: 0.25, fadeUs: 300_000 };

/**
 * 8 s of music on the "music" Track, and a voice-over on "voice" from 2 s to 4 s and
 * from 4.5 s to 5 s (a pause of 0.5 s, so the music stays down between them).
 */
function project(musicUri: string, voiceUri: string, ducking: DuckingV1 | null = DUCKING) {
  const builder = new ProjectBuilder("render-ducking");
  for (const [id, uri] of [
    ["song", musicUri],
    ["speech", voiceUri],
  ] as const) {
    builder.withAsset(MEDIA_FIXTURES.spokenAudio, {
      id,
      sourceUri: uri,
      probe: { ...MEDIA_FIXTURES.spokenAudio.expectedProbe, durationUs: 8 * S },
    });
  }
  builder.withTrack("audio", { id: "music", order: 0 });
  builder.withTrack("audio", { id: "voice", order: 1 });
  builder.withClip("music", "song", {
    id: "song-clip",
    timelineStartUs: 0,
    timelineDurationUs: 8 * S,
    sourceStartUs: 0,
    sourceDurationUs: 8 * S,
    gain: 1,
  });
  for (const [id, start, duration] of [
    ["v1", 2 * S, 2 * S],
    ["v2", 4_500_000, 500_000],
  ] as const) {
    builder.withClip("voice", "speech", {
      id,
      timelineStartUs: start,
      timelineDurationUs: duration,
      sourceStartUs: 0,
      sourceDurationUs: duration,
      gain: 1,
    });
  }
  const snapshot = builder.build() as ProjectSnapshotV1;
  if (ducking !== null) snapshot.variants[snapshot.activeVariantId]!.ducking = ducking;
  return snapshot;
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

const audioNode = (snapshot: ProjectSnapshotV1, id: string) =>
  compile(snapshot).nodes.find((node): node is AudioNode => node.id === `audio:${id}`);

describe("ducking in exports", () => {
  it("lowers only the music, over the speech merged across short pauses", () => {
    const snapshot = project("file:///media/song.wav", "file:///media/voice.wav");
    const variant = snapshot.variants[snapshot.activeVariantId]!;
    expect(speechRanges(snapshot, variant, DUCKING)).toEqual([{ startUs: 2 * S, endUs: 5 * S }]);
    expect(audioNode(snapshot, "song-clip")?.ducking).toEqual({
      level: 0.25,
      fadeUs: 300_000,
      ranges: [{ startUs: 2 * S, endUs: 5 * S }],
    });
    expect(audioNode(snapshot, "v1")).not.toHaveProperty("ducking");
    const graph = compile(snapshot);
    expect(RenderGraphSchema.parse(JSON.parse(JSON.stringify(graph)))).toEqual(graph);
    expect(
      duckingVolume({ level: 0.25, fadeUs: 300_000, ranges: [{ startUs: 2 * S, endUs: 5 * S }] }),
    ).toBe(
      "volume=eval=frame:volume='1-0.750000*(clip(min((t-1.700000)/0.300000,(5.300000-t)/0.300000),0,1))'",
    );
  });

  it("follows the same curve as the Preview: down before speech, up after it", () => {
    const ranges = [{ startUs: 2 * S, endUs: 5 * S }];
    expect(duckingGainAt(DUCKING, ranges, S)).toBe(1);
    expect(duckingGainAt(DUCKING, ranges, 1_850_000)).toBeCloseTo(0.625);
    expect(duckingGainAt(DUCKING, ranges, 3 * S)).toBe(0.25);
    expect(duckingGainAt(DUCKING, ranges, 5_150_000)).toBeCloseTo(0.625);
    expect(duckingGainAt(DUCKING, ranges, 6 * S)).toBe(1);
  });

  it("leaves music alone without ducking", () => {
    expect(
      audioNode(project("file:///a.wav", "file:///b.wav", null), "song-clip"),
    ).not.toHaveProperty("ducking");
  });
});

const ffmpeg = await run("ffmpeg", ["-hide_banner", "-version"]).then(
  () => true,
  () => false,
);

async function meanVolume(file: string, startS: number, durationS: number): Promise<number> {
  const { stderr } = await run("ffmpeg", [
    "-hide_banner",
    "-ss",
    String(startS),
    "-t",
    String(durationS),
    "-i",
    file,
    // Only the music's frequency, so the voice-over does not count.
    "-af",
    "bandpass=f=220:width_type=q:w=8,volumedetect",
    "-f",
    "null",
    "-",
  ]);
  const match = /mean_volume: (-?[\d.]+) dB/.exec(stderr);
  if (match === null) throw new Error(stderr);
  return Number(match[1]);
}

describe.skipIf(!ffmpeg)("ducking with real FFmpeg", () => {
  it("lowers the music by 12 dB (25%) while the voice-over plays", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencut-ducking-"));
    try {
      const tone = async (name: string, hz: number) => {
        const path = join(root, `${name}.wav`);
        await run("ffmpeg", [
          "-hide_banner",
          "-loglevel",
          "error",
          "-f",
          "lavfi",
          "-i",
          `sine=f=${String(hz)}:d=8:sample_rate=48000`,
          path,
        ]);
        return pathToFileURL(path).href;
      };
      const output = join(root, "out.mp4");
      const plan = buildFfmpegPlan(
        compile(project(await tone("song", 220), await tone("voice", 1_000)), output),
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
      const before = await meanVolume(output, 0.5, 1);
      const during = await meanVolume(output, 2.5, 2);
      const after = await meanVolume(output, 6, 1.5);
      // 25% is about 12 dB down.
      expect(before - during).toBeGreaterThan(10.5);
      expect(before - during).toBeLessThan(13.5);
      expect(Math.abs(after - before)).toBeLessThan(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
