import { copyFile, constants, link, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  createProjectMediaPathPolicy,
  MEDIA_PROCESS_ERROR_CODES,
  MediaProcessError,
  progressPercent,
  type MediaProcessAdapters,
} from "@opencut/media-process";
import {
  audioEncodeOptions,
  buildFfmpegPlan,
  concatList,
  isInsideDirectory,
  partGraph,
  planParts,
  type FfmpegRenderPlan,
  RenderGraphError,
  validateRenderGraph,
  type RenderGraph,
} from "@opencut/render-graph";

import { RENDER_ERROR_CODES, RenderJobError } from "./errors.js";
import { drawOverlays } from "./overlay-frames.js";
import type { RenderOutput, RenderWorkerJob, RenderWorkerProgress } from "./protocol.js";

/*
 * Runs one Render Job inside the worker (Requirements 8.2–8.6).
 *
 * 1. preparing: re-validate the graph and every folder, write caption scripts into the
 *    job's scratch folder, and draw the overlays (Text Overlays, animated pictures) there.
 * 2. rendering: run the FFmpeg plan, writing to a temporary file in the scratch folder,
 *    and report progress from FFmpeg's output time.
 * 3. verifying: probe the temporary file and check streams, size, codecs, and duration
 *    against the preset; a file that does not match is discarded. A still must be one
 *    PNG picture of the preset's size.
 * 4. Move the file into the export folder without replacing an existing file.
 * The scratch folder is removed whether the job completes, fails, or is cancelled, so a
 * partial video never appears in the export folder.
 */

export interface RunRenderJobOptions {
  readonly media: Pick<MediaProcessAdapters, "ffmpeg" | "probe">;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: RenderWorkerProgress) => void;
  /** Picture inputs per part for long Timelines (see planParts); tests set it lower. */
  readonly partInputBudget?: number;
}

/** Share of the progress bar for each phase. */
const PREPARING_END = 2;
const RENDERING_END = 95;

/** Allowed difference between the Timeline and the file's duration. */
export function durationTolerance(graph: RenderGraph): number {
  return Math.round(1_000_000 / graph.preset.fps) + 100_000;
}

function cancelled(): MediaProcessError {
  return new MediaProcessError(MEDIA_PROCESS_ERROR_CODES.cancelled, "The export was cancelled.");
}

export async function runRenderJob(
  job: RenderWorkerJob,
  options: RunRenderJobOptions,
): Promise<RenderOutput> {
  const { graph, directories, workDirectory } = job;
  // Progress never goes back: FFmpeg can send a block without a time (counted as 0)
  // after later ones, which would make the progress bar jump backwards.
  let highestPercent = 0;
  const report = (progress: RenderWorkerProgress) => {
    highestPercent = Math.max(highestPercent, progress.percent);
    try {
      options.onProgress?.({ ...progress, percent: highestPercent });
    } catch {
      // Progress observers must not affect the job.
    }
  };
  const checkCancelled = () => {
    if (options.signal?.aborted === true) throw cancelled();
  };
  report({ phase: "preparing", percent: 0, processedDurationUs: null });

  const issues = validateRenderGraph(graph, { renderRoot: directories.renderOutputRoot });
  if (issues.length > 0) throw new RenderGraphError(issues);
  const encode = graph.nodes.find((node) => node.id === graph.outputNodeId);
  if (encode?.type !== "encode") throw new RenderJobError(RENDER_ERROR_CODES.invalidJob);
  if (!isInsideDirectory(directories.temporaryRoot, workDirectory)) {
    throw new RenderJobError(RENDER_ERROR_CODES.invalidJob);
  }
  const policy = createProjectMediaPathPolicy(
    { ...directories, proxyRoot: directories.temporaryRoot },
    { mediaRoots: job.mediaRoots },
  );

  try {
    await mkdir(workDirectory, { recursive: true });
    const overlays = await drawOverlays(graph, {
      workDirectory,
      policy,
      media: options.media,
      timeoutMs: job.timeoutMs,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      onProgress: (share) =>
        report({ phase: "preparing", percent: PREPARING_END * share, processedDurationUs: null }),
    });
    checkCancelled();
    const still = encode.still !== undefined;
    const temporaryOutput = join(workDirectory, still ? "output.png" : "output.mp4");
    const drawnInput = (nodeId: string) => {
      const overlay = overlays.get(nodeId);
      if (overlay === undefined) throw new RenderJobError(RENDER_ERROR_CODES.invalidJob);
      return overlay;
    };
    // A still is at most a few seconds of picture, so it is always rendered in one part.
    const parts = still
      ? [{ startUs: 0, endUs: graph.durationUs }]
      : planParts(graph, options.partInputBudget);
    report({ phase: "rendering", percent: PREPARING_END, processedDurationUs: 0 });

    /** Runs one FFmpeg plan; `doneUs` is Timeline time finished before it, `shareUs` its span. */
    const render = async (
      plan: FfmpegRenderPlan,
      doneUs: number,
      shareUs: number,
      totalUs: number,
    ) => {
      for (const script of plan.scripts) await writeFile(script.path, script.content, "utf8");
      checkCancelled();
      await options.media.ffmpeg({
        policy,
        inputs: plan.inputs.map((input) => ({ path: input.path, options: [...input.options] })),
        outputs: [{ path: plan.outputPath, options: [...plan.outputOptions] }],
        globalOptions: plan.filterComplex === "" ? [] : ["-filter_complex", plan.filterComplex],
        overwrite: true,
        limits: { timeoutMs: job.timeoutMs },
        ...(options.signal === undefined ? {} : { signal: options.signal }),
        onProgress: (progress) => {
          const within = progress.outTimeUs === null ? 0 : Math.min(progress.outTimeUs, shareUs);
          const done = Math.min(doneUs + within, graph.durationUs);
          const share = progressPercent(Math.min(doneUs + within, totalUs), totalUs) ?? 0;
          report({
            phase: "rendering",
            percent: PREPARING_END + ((RENDERING_END - PREPARING_END) * share) / 100,
            processedDurationUs: done,
          });
        },
      });
    };

    if (parts.length === 1) {
      const plan = buildFfmpegPlan(graph, {
        scriptPath: (index) => join(workDirectory, `captions-${String(index)}.ass`),
        drawnInput,
        outputPath: temporaryOutput,
      });
      await render(plan, 0, graph.durationUs, graph.durationUs);
    } else {
      // A long Timeline: the picture in parts, the sound once, then both joined. The
      // sound and the join count as one more part's worth of progress.
      const total = graph.durationUs * 1.1;
      const names: string[] = [];
      for (const [index, part] of parts.entries()) {
        const name = `part-${String(index).padStart(4, "0")}.ts`;
        names.push(name);
        const plan = buildFfmpegPlan(partGraph(graph, part), {
          scriptPath: (batch) =>
            join(workDirectory, `captions-${String(index)}-${String(batch)}.ass`),
          drawnInput,
          streams: "video",
          outputPath: join(workDirectory, name),
        });
        await render(plan, part.startUs, part.endUs - part.startUs, total);
      }
      const sound = join(workDirectory, "sound.wav");
      await render(
        buildFfmpegPlan(graph, {
          scriptPath: (index) => join(workDirectory, `unused-${String(index)}.ass`),
          drawnInput,
          streams: "audio",
          outputPath: sound,
        }),
        graph.durationUs,
        graph.durationUs * 0.05,
        total,
      );
      const list = join(workDirectory, "parts.ffconcat");
      await writeFile(list, concatList(names), "utf8");
      checkCancelled();
      await options.media.ffmpeg({
        policy,
        inputs: [
          { path: list, options: ["-f", "concat"] },
          { path: sound, options: [] },
        ],
        outputs: [
          {
            path: temporaryOutput,
            options: [
              ...["-map", "0:v", "-map", "1:a", "-c:v", "copy"],
              ...audioEncodeOptions(graph),
              ...["-movflags", "+faststart", "-t", (graph.durationUs / 1_000_000).toFixed(6)],
              ...["-f", "mp4"],
            ],
          },
        ],
        overwrite: true,
        limits: { timeoutMs: job.timeoutMs },
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      });
    }
    checkCancelled();
    report({ phase: "verifying", percent: RENDERING_END, processedDurationUs: graph.durationUs });

    const probe = await options.media.probe({
      policy,
      inputPath: temporaryOutput,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const video = probe.streams.filter((stream) => stream.kind === "video");
    const audio = probe.streams.filter((stream) => stream.kind === "audio");
    const { preset } = graph;
    const valid = still
      ? video.length === 1 &&
        audio.length === 0 &&
        video[0]?.codec === "png" &&
        video[0].width === preset.width &&
        video[0].height === preset.height
      : video.length === 1 &&
        audio.length === 1 &&
        video[0]?.codec === "h264" &&
        video[0].width === preset.width &&
        video[0].height === preset.height &&
        audio[0]?.codec === "aac" &&
        audio[0].sampleRate === preset.audio.sampleRate &&
        audio[0].channels === preset.audio.channels &&
        Math.abs(probe.durationUs - graph.durationUs) <= durationTolerance(graph);
    if (!valid) throw new RenderJobError(RENDER_ERROR_CODES.outputInvalid);
    checkCancelled();

    // Move into place without replacing an existing file. A hard link fails when the
    // name is taken; across file systems, an exclusive copy does the same.
    await mkdir(dirname(encode.outputPath), { recursive: true });
    try {
      await link(temporaryOutput, encode.outputPath);
    } catch (error) {
      const code =
        typeof error === "object" && error !== null && "code" in error
          ? (error as { code: unknown }).code
          : "";
      if (code === "EEXIST") throw new RenderJobError(RENDER_ERROR_CODES.outputExists);
      if (code !== "EXDEV" && code !== "EPERM" && code !== "ENOTSUP") throw error;
      try {
        await copyFile(temporaryOutput, encode.outputPath, constants.COPYFILE_EXCL);
      } catch (copyError) {
        const copyCode =
          typeof copyError === "object" && copyError !== null && "code" in copyError
            ? (copyError as { code: unknown }).code
            : "";
        // Never leave a partial copy behind; an existing file is not ours to remove.
        if (copyCode !== "EEXIST")
          await rm(encode.outputPath, { force: true }).catch(() => undefined);
        throw copyCode === "EEXIST"
          ? new RenderJobError(RENDER_ERROR_CODES.outputExists)
          : copyError;
      }
    }
    const size = (await stat(encode.outputPath)).size;
    report({ phase: "verifying", percent: 100, processedDurationUs: graph.durationUs });
    return {
      path: encode.outputPath,
      sizeBytes: size,
      width: preset.width,
      height: preset.height,
      // A picture has no length.
      durationUs: still ? 0 : probe.durationUs,
    };
  } finally {
    await rm(workDirectory, { recursive: true, force: true }).catch(() => undefined);
  }
}
