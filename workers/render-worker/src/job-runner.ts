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
  buildFfmpegPlan,
  isInsideDirectory,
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
 *    against the preset; a file that does not match is discarded.
 * 4. Move the file into the export folder without replacing an existing file.
 * The scratch folder is removed whether the job completes, fails, or is cancelled, so a
 * partial video never appears in the export folder.
 */

export interface RunRenderJobOptions {
  readonly media: Pick<MediaProcessAdapters, "ffmpeg" | "probe">;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: RenderWorkerProgress) => void;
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
  const report = (progress: RenderWorkerProgress) => {
    try {
      options.onProgress?.(progress);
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
    const plan = buildFfmpegPlan(graph, {
      scriptPath: (index) => join(workDirectory, `captions-${String(index)}.ass`),
      drawnInput: (nodeId) => {
        const overlay = overlays.get(nodeId);
        if (overlay === undefined) throw new RenderJobError(RENDER_ERROR_CODES.invalidJob);
        return overlay;
      },
    });
    for (const script of plan.scripts) await writeFile(script.path, script.content, "utf8");
    const temporaryOutput = join(workDirectory, "output.mp4");
    checkCancelled();
    report({ phase: "rendering", percent: PREPARING_END, processedDurationUs: 0 });

    await options.media.ffmpeg({
      policy,
      inputs: plan.inputs.map((input) => ({ path: input.path, options: [...input.options] })),
      outputs: [{ path: temporaryOutput, options: [...plan.outputOptions] }],
      globalOptions: ["-filter_complex", plan.filterComplex],
      overwrite: true,
      limits: { timeoutMs: job.timeoutMs },
      ...(options.signal === undefined ? {} : { signal: options.signal }),
      onProgress: (progress) => {
        const done =
          progress.outTimeUs === null ? null : Math.min(progress.outTimeUs, graph.durationUs);
        const share = progressPercent(done, graph.durationUs) ?? 0;
        report({
          phase: "rendering",
          percent: PREPARING_END + ((RENDERING_END - PREPARING_END) * share) / 100,
          processedDurationUs: done,
        });
      },
    });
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
    const valid =
      video.length === 1 &&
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
      durationUs: probe.durationUs,
    };
  } finally {
    await rm(workDirectory, { recursive: true, force: true }).catch(() => undefined);
  }
}
