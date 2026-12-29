import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { ClipV1, ProjectSnapshotV1, SourceAssetV1, TrackV1 } from "@opencut/contracts";
import { createMediaProcessAdapters, resolveMediaExecutable } from "@opencut/media-process";
import { compileRenderGraph, EXPORT_PRESETS, type ExportPresetId } from "@opencut/render-graph";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { placeTitlePreset, TITLE_PRESETS } from "@opencut/timeline-core";
import { TRANSITION_KINDS } from "@opencut/transitions";
import { describe, expect, it } from "vitest";

import { runRenderJob } from "./job-runner.js";
import { RenderWorkerJobSchema } from "./protocol.js";

/*
 * Final checkpoint of the transitions and text spec (task 6.1): one export per Aspect
 * Ratio with every Transition Kind and every Title Preset, through the real Render Job
 * (Render Graph, overlay drawing, FFmpeg, and output checks). Slow, so it runs only with
 * OPENCUT_CHECKPOINT=1.
 */

const S = 1_000_000;
const CLIP_US = 600_000;
const TRANSITION_US = 300_000;
const TITLE_US = 2_000_000;
const run = promisify(execFile);
/** Kinds whose middle frame is black: they close to black and open again. */
const THROUGH_BLACK: ReadonlySet<string> = new Set(["fade_black", "circle_crop", "rect_crop"]);
const enabled =
  process.env["OPENCUT_CHECKPOINT"] === "1" &&
  (await resolveMediaExecutable("ffmpeg").then(
    () => true,
    () => false,
  ));

function video(path: string): Partial<SourceAssetV1> {
  return {
    id: "source",
    kind: "video",
    sourceUri: pathToFileURL(path).href,
    probe: {
      format: "matroska,webm",
      durationUs: 60 * S,
      sizeBytes: 1,
      streams: [
        {
          index: 0,
          kind: "video",
          codec: "vp9",
          durationUs: 60 * S,
          width: 640,
          height: 360,
          frameRate: 30,
          sampleRate: null,
          channels: null,
        },
        {
          index: 1,
          kind: "audio",
          codec: "opus",
          durationUs: 60 * S,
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

/**
 * One clip per Transition Kind plus one, back to back from the middle of a 60 s source,
 * each joined to the next by the next Kind; and every Title Preset in turn above them.
 */
function project(source: string, aspect: "16:9" | "9:16"): ProjectSnapshotV1 {
  const builder = new ProjectBuilder(`checkpoint-${aspect === "16:9" ? "wide" : "tall"}`);
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, video(source));
  builder.withTrack("video", { id: "v", order: 0 });
  builder.withTrack("graphic", { id: "titles", order: 1 });
  for (let index = 0; index <= TRANSITION_KINDS.length; index += 1) {
    builder.withClip("v", "source", {
      id: `clip-${String(index)}`,
      timelineStartUs: index * CLIP_US,
      timelineDurationUs: CLIP_US,
      sourceStartUs: 5 * S + index * 500_000,
      sourceDurationUs: CLIP_US,
      gain: 1,
    });
  }
  const snapshot = builder.build() as ProjectSnapshotV1;
  const variant = snapshot.variants[snapshot.activeVariantId]!;
  const placedVariant = {
    ...variant,
    aspectRatio: aspect,
    safeZonePreset: aspect === "16:9" ? ("youtube" as const) : ("tiktok" as const),
  };
  const titles: ClipV1[] = TITLE_PRESETS.map((preset, index) => {
    const placed = placeTitlePreset(preset, placedVariant);
    return {
      id: `title-${preset.id}`,
      assetId: null,
      timelineStartUs: index * TITLE_US,
      timelineDurationUs: TITLE_US,
      sourceStartUs: 0,
      sourceDurationUs: TITLE_US,
      transform: placed.transform,
      gain: null,
      generatedContent: {
        type: "text",
        text: `${preset.name}: Fractions ½ ¾`,
        style: {
          fontFamily: "sans-serif",
          fontSizePx: 48,
          color: "#ffffff",
          backgroundColor: null,
          align: "center",
        },
        textStyle: placed.textStyle,
      },
      animation: placed.animation,
    };
  });
  snapshot.variants[snapshot.activeVariantId] = {
    ...placedVariant,
    tracks: placedVariant.tracks.map((track): TrackV1 =>
      track.id === "v"
        ? {
            ...track,
            transitions: TRANSITION_KINDS.map((kind, index) => ({
              id: `t-${kind.id}`,
              kind: kind.id,
              fromClipId: `clip-${String(index)}`,
              toClipId: `clip-${String(index + 1)}`,
              durationUs: TRANSITION_US,
              easing: index % 3 === 0 ? "ease_in_out" : "linear",
              audioCrossfade: index % 2 === 0,
            })),
          }
        : { ...track, clips: titles },
    ),
  };
  return snapshot;
}

describe.skipIf(!enabled)("checkpoint export with every Transition Kind and Title Preset", () => {
  for (const preset of ["youtube", "tiktok"] as const satisfies readonly ExportPresetId[]) {
    it(`exports the ${preset} preset`, async () => {
      const workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-checkpoint-")));
      try {
        const media = join(workspace, "media");
        await mkdir(media);
        const source = join(media, "source.webm");
        await run(await resolveMediaExecutable("ffmpeg"), [
          ...["-nostdin", "-hide_banner", "-loglevel", "error", "-f", "lavfi"],
          ...["-i", "testsrc2=s=640x360:d=60:r=30", "-f", "lavfi", "-i", "sine=f=440:d=60"],
          ...["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8"],
          ...["-c:a", "libopus", "-shortest", source],
        ]);
        const snapshot = project(source, preset === "youtube" ? "16:9" : "9:16");
        const projectRoot = join(workspace, "project");
        const directories = {
          projectRoot,
          temporaryRoot: join(projectRoot, "temporary"),
          renderOutputRoot: join(projectRoot, "renders"),
        };
        const graph = compileRenderGraph(snapshot, {
          preset: {
            ...EXPORT_PRESETS[preset],
            video: { ...EXPORT_PRESETS[preset].video, speed: "ultrafast" },
          },
          outputPath: join(directories.renderOutputRoot, `${preset}.mp4`),
          renderRoot: directories.renderOutputRoot,
        });
        expect(graph.nodes.filter((node) => node.type === "transition")).toHaveLength(
          TRANSITION_KINDS.length,
        );
        expect(graph.nodes.filter((node) => node.type === "drawn")).toHaveLength(
          TITLE_PRESETS.length,
        );
        const started = Date.now();
        const output = await runRenderJob(
          RenderWorkerJobSchema.parse({
            protocolVersion: 1,
            jobId: `checkpoint-${preset}`,
            projectId: snapshot.projectId,
            graph: JSON.parse(JSON.stringify(graph)) as unknown,
            directories,
            mediaRoots: [media],
            workDirectory: join(directories.temporaryRoot, "renders", preset),
            timeoutMs: 1_200_000,
          }),
          { media: createMediaProcessAdapters() },
        );
        const seconds = (Date.now() - started) / 1_000;
        // The middle frame of every Transition shows picture (none is black or missing),
        // except the kinds that pass through black there by design.
        const middles = TRANSITION_KINDS.map((_, index) =>
          Math.round(((index + 1) * CLIP_US * 30) / S),
        );
        const { stdout } = await run(
          await resolveMediaExecutable("ffmpeg"),
          [
            ...["-nostdin", "-hide_banner", "-loglevel", "error", "-i", output.path],
            ...[
              "-vf",
              `select=${middles.map((frame) => `eq(n\\,${String(frame)})`).join("+")},scale=64:36`,
            ],
            ...["-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
          ],
          { encoding: "buffer", maxBuffer: 1 << 24 },
        );
        expect(stdout.length).toBe(64 * 36 * middles.length);
        for (let frame = 0; frame < middles.length; frame += 1) {
          const pixels = stdout.subarray(frame * 64 * 36, (frame + 1) * 64 * 36);
          const mean = pixels.reduce((sum, value) => sum + value, 0) / pixels.length;
          const kind = TRANSITION_KINDS[frame]?.id ?? "";
          if (THROUGH_BLACK.has(kind)) continue;
          expect(mean, `${kind} at its middle`).toBeGreaterThan(20);
        }
        const expectedUs = (TRANSITION_KINDS.length + 1) * CLIP_US;
        expect(Math.abs(output.durationUs - expectedUs)).toBeLessThan(100_000);
        console.info(
          `Checkpoint ${preset}: ${String(output.width)}x${String(output.height)}, ${(output.durationUs / S).toFixed(2)} s, ${(output.sizeBytes / 1e6).toFixed(1)} MB, rendered in ${seconds.toFixed(1)} s`,
        );
      } finally {
        await rm(workspace, { recursive: true, force: true });
      }
    }, 1_500_000);
  }
});
