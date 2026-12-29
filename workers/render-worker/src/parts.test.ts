import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { ClipV1, ProjectSnapshotV1, SourceAssetV1, TrackV1 } from "@opencut/contracts";
import { createMediaProcessAdapters, resolveMediaExecutable } from "@opencut/media-process";
import {
  compileRenderGraph,
  EXPORT_PRESETS,
  partGraph,
  planParts,
  type RenderGraph,
} from "@opencut/render-graph";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { BASE_TEXT_STYLE } from "@opencut/timeline-core";
import { describe, expect, it } from "vitest";

import { runRenderJob } from "./job-runner.js";
import { RenderWorkerJobSchema } from "./protocol.js";

/*
 * Long Timelines are rendered in parts (planParts): the same project rendered in one
 * piece and in parts gives the same video, frame for frame within encoding noise, and
 * the same sound.
 */

const S = 1_000_000;
const W = 640;
const H = 360;
const FPS = 30;
const run = promisify(execFile);
const ffmpegAvailable = await resolveMediaExecutable("ffmpeg").then(
  () => true,
  () => false,
);

function video(path: string): Partial<SourceAssetV1> {
  return {
    id: "source",
    kind: "video",
    sourceUri: pathToFileURL(path).href,
    probe: {
      format: "matroska,webm",
      durationUs: 30 * S,
      sizeBytes: 1,
      streams: [
        {
          index: 0,
          kind: "video",
          codec: "vp9",
          durationUs: 30 * S,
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
          durationUs: 30 * S,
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

/** Ten 0.8 s clips joined by Transitions, and a title fading in across a part boundary. */
function project(source: string): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("parts");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, video(source));
  builder.withTrack("video", { id: "v", order: 0 });
  builder.withTrack("graphic", { id: "g", order: 1 });
  for (let index = 0; index < 10; index += 1) {
    builder.withClip("v", "source", {
      id: `c${String(index)}`,
      timelineStartUs: index * 800_000,
      timelineDurationUs: 800_000,
      sourceStartUs: 2 * S + index * 1_500_000,
      sourceDurationUs: 800_000,
      gain: 1,
    });
  }
  const snapshot = builder.build() as ProjectSnapshotV1;
  const variant = snapshot.variants[snapshot.activeVariantId]!;
  const title: ClipV1 = {
    id: "title",
    assetId: null,
    timelineStartUs: 1_500_000,
    timelineDurationUs: 3_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 3_000_000,
    transform: null,
    gain: null,
    generatedContent: {
      type: "text",
      text: "Halves",
      style: {
        fontFamily: "sans-serif",
        fontSizePx: 40,
        color: "#ffffff",
        backgroundColor: null,
        align: "center",
      },
      textStyle: { ...BASE_TEXT_STYLE, fontSizePx: 160 },
    },
    animation: {
      in: { preset: "fade", durationUs: 1_000_000, easing: "linear" },
      out: null,
      emphasis: null,
      keyframes: [],
    },
  };
  snapshot.variants[snapshot.activeVariantId] = {
    ...variant,
    tracks: variant.tracks.map((track): TrackV1 =>
      track.id === "v"
        ? {
            ...track,
            transitions: Array.from({ length: 9 }, (_, index) => ({
              id: `t${String(index)}`,
              kind: ["wipe_left", "dissolve", "circle_open"][index % 3]!,
              fromClipId: `c${String(index)}`,
              toClipId: `c${String(index + 1)}`,
              durationUs: 300_000,
              easing: index % 2 === 0 ? "linear" : "ease_in_out",
              audioCrossfade: true,
            })),
          }
        : { ...track, clips: [title] },
    ),
  };
  return snapshot;
}

describe("render parts", () => {
  it("splits on whole seconds outside Transitions, and keeps only what shows in a part", () => {
    const graph = compileRenderGraph(project("/media/source.webm"), {
      preset: { ...EXPORT_PRESETS.youtube, width: W, height: H },
      outputPath: "/r/o.mp4",
      renderRoot: "/r",
    });
    const parts = planParts(graph, 4);
    expect(parts.length).toBeGreaterThan(2);
    expect(parts[0]?.startUs).toBe(0);
    expect(parts.at(-1)?.endUs).toBe(graph.durationUs);
    for (const [index, part] of parts.entries()) {
      if (index > 0) expect(part.startUs).toBe(parts[index - 1]?.endUs);
      if (part.endUs !== graph.durationUs) expect(part.endUs % S).toBe(0);
      for (const node of graph.nodes) {
        if (node.type === "transition") {
          expect(part.endUs <= node.startUs || part.endUs >= node.endUs).toBe(true);
        }
      }
    }
    // A small graph stays in one piece.
    expect(planParts(graph, 100)).toEqual([{ startUs: 0, endUs: graph.durationUs }]);

    const second = partGraph(graph, parts[1]!);
    expect(second.durationUs).toBe(parts[1]!.endUs - parts[1]!.startUs);
    expect(second.nodes.some((node) => node.type === "audio")).toBe(false);
    for (const node of second.nodes) {
      if (node.type === "trim") {
        expect(node.timelineStartUs).toBeGreaterThanOrEqual(0);
        expect(node.timelineStartUs + node.timelineDurationUs).toBeLessThanOrEqual(
          second.durationUs,
        );
      }
    }
  });

  it.skipIf(!ffmpegAvailable)(
    "renders the same video and sound in parts as in one piece",
    async () => {
      const workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-parts-")));
      try {
        const media = join(workspace, "media");
        await mkdir(media);
        const source = join(media, "source.webm");
        await run(await resolveMediaExecutable("ffmpeg"), [
          ...["-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi"],
          ...["-i", "testsrc2=s=320x180:d=30:r=30", "-f", "lavfi", "-i", "sine=f=330:d=30"],
          ...["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8"],
          ...["-c:a", "libopus", "-shortest", source],
        ]);
        const snapshot = project(source);
        const render = async (name: string, budget: number) => {
          const projectRoot = join(workspace, name);
          const directories = {
            projectRoot,
            temporaryRoot: join(projectRoot, "temporary"),
            renderOutputRoot: join(projectRoot, "renders"),
          };
          const graph: RenderGraph = compileRenderGraph(snapshot, {
            preset: {
              ...EXPORT_PRESETS.youtube,
              width: W,
              height: H,
              fps: FPS,
              video: { ...EXPORT_PRESETS.youtube.video, speed: "ultrafast", crf: 4 },
            },
            outputPath: join(directories.renderOutputRoot, "out.mp4"),
            renderRoot: directories.renderOutputRoot,
          });
          const output = await runRenderJob(
            RenderWorkerJobSchema.parse({
              protocolVersion: 1,
              jobId: name,
              projectId: snapshot.projectId,
              graph: JSON.parse(JSON.stringify(graph)) as unknown,
              directories,
              mediaRoots: [media],
              workDirectory: join(directories.temporaryRoot, "renders", name),
              timeoutMs: 300_000,
            }),
            { media: createMediaProcessAdapters(), partInputBudget: budget },
          );
          return { output, parts: planParts(graph, budget).length };
        };
        const whole = await render("whole", 1_000);
        const split = await render("split", 4);
        expect(whole.parts).toBe(1);
        expect(split.parts).toBeGreaterThan(2);
        expect(Math.abs(split.output.durationUs - whole.output.durationUs)).toBeLessThan(40_000);

        const frames = async (path: string) =>
          (
            await run(
              "ffmpeg",
              [
                ...["-hide_banner", "-loglevel", "error", "-i", path],
                ...["-f", "rawvideo", "-pix_fmt", "gray", "-"],
              ],
              { encoding: "buffer", maxBuffer: 1 << 28 },
            )
          ).stdout;
        const a = await frames(whole.output.path);
        const b = await frames(split.output.path);
        const size = W * H;
        expect(b.length).toBe(a.length);
        let worst = 0;
        for (let frame = 0; frame < a.length / size; frame += 1) {
          let sum = 0;
          for (let index = frame * size; index < (frame + 1) * size; index += 1) {
            sum += Math.abs(a[index]! - b[index]!);
          }
          worst = Math.max(worst, sum / size / 255);
        }
        // Every frame matches within encoding noise: none is shifted or missing.
        expect(worst).toBeLessThan(0.01);

        const sound = async (path: string) =>
          (
            await run(
              "ffmpeg",
              [
                ...["-hide_banner", "-loglevel", "error", "-i", path, "-vn"],
                ...["-ac", "1", "-ar", "8000", "-f", "s16le", "-"],
              ],
              { encoding: "buffer", maxBuffer: 1 << 26 },
            )
          ).stdout;
        const sa = await sound(whole.output.path);
        const sb = await sound(split.output.path);
        let difference = 0;
        let level = 0;
        const count = Math.min(sa.length, sb.length) / 2;
        for (let index = 0; index < count; index += 1) {
          const x = sa.readInt16LE(index * 2);
          const y = sb.readInt16LE(index * 2);
          difference += Math.abs(x - y);
          level += Math.abs(x);
        }
        expect(difference / level).toBeLessThan(0.05);
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    },
    300_000,
  );
});
