import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, relative } from "node:path";
import { pathToFileURL } from "node:url";

import type { MediaJobOutputV1 } from "@opencut/contracts";
import {
  canonicalizePath,
  createProjectMediaPathPolicy,
  isWithinRoot,
  MEDIA_PROCESS_ERROR_CODES,
  MediaProcessError,
  progressPercent,
  toAbsoluteFilesystemPath,
  type FfmpegProgress,
  type MediaPathPolicy,
  type MediaProcessAdapters,
} from "@opencut/media-process";

import { MEDIA_WORKER_ERROR_CODES, MediaWorkerJobError, outputWriteError } from "./errors.js";
import type {
  AudioExtractionJobSettings,
  MediaWorkerJob,
  MediaWorkerProgress,
  ProxyJobSettings,
  ThumbnailJobSettings,
  WaveformJobSettings,
} from "./protocol.js";
import { computeWaveformPeaks } from "./waveform.js";

export interface RunMediaJobOptions {
  readonly media: Pick<MediaProcessAdapters, "ffmpeg" | "resolveExecutable">;
  readonly signal?: AbortSignal | undefined;
  readonly onProgress?: ((progress: MediaWorkerProgress) => void) | undefined;
}

/** Share of the waveform job spent decoding; the rest is computing and writing peaks. */
const WAVEFORM_DECODE_SHARE = 95;

function pathRejected(message: string): MediaProcessError {
  return new MediaProcessError(MEDIA_PROCESS_ERROR_CODES.pathRejected, message);
}

function cancelled(): MediaProcessError {
  return new MediaProcessError(MEDIA_PROCESS_ERROR_CODES.cancelled, "The media job was cancelled.");
}

function throwIfCancelled(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw cancelled();
}

/** Canonical `candidate`, which must lie strictly inside one of `roots`. */
async function resolveStrictlyWithin(
  roots: readonly string[],
  candidate: string,
  message: string,
): Promise<string> {
  const canonical = await canonicalizePath(toAbsoluteFilesystemPath(candidate));
  for (const root of roots) {
    const canonicalRoot = await canonicalizePath(root);
    if (isWithinRoot(canonicalRoot, canonical) && relative(canonicalRoot, canonical) !== "") {
      return canonical;
    }
  }
  throw pathRejected(message);
}

function seconds(us: number): string {
  return (us / 1_000_000).toFixed(6);
}

interface ProducedOutput {
  readonly mimeType: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly durationUs: number | null;
}

function proxyOptions(settings: ProxyJobSettings): string[] {
  const filters = [`scale=${String(settings.width)}:${String(settings.height)}:flags=bicubic`];
  if (settings.maxFrameRate !== null) {
    filters.push(`fps=${String(settings.maxFrameRate)}`);
  }
  filters.push("format=yuv420p");
  return [
    "-map",
    "0:v:0",
    ...(settings.includeAudio ? ["-map", "0:a:0"] : []),
    "-sn",
    "-dn",
    "-vf",
    filters.join(","),
    "-c:v",
    "libx264",
    "-preset",
    "veryfast",
    "-crf",
    "28",
    "-g",
    "30",
    ...(settings.includeAudio ? ["-c:a", "aac", "-b:a", "128k", "-ac", "2"] : ["-an"]),
    "-movflags",
    "+faststart",
    "-f",
    "mp4",
  ];
}

function thumbnailOptions(settings: ThumbnailJobSettings): string[] {
  return [
    "-map",
    "0:v:0",
    "-frames:v",
    "1",
    "-vf",
    `scale=${String(settings.width)}:${String(settings.height)}:flags=bicubic`,
    "-q:v",
    "3",
    "-f",
    "image2",
    "-update",
    "1",
  ];
}

function waveformOptions(settings: WaveformJobSettings): string[] {
  return [
    "-map",
    "0:a:0",
    "-vn",
    "-sn",
    "-dn",
    "-ac",
    "1",
    "-ar",
    String(settings.sampleRate),
    "-c:a",
    "pcm_s16le",
    "-f",
    "s16le",
  ];
}

function audioExtractionOptions(settings: AudioExtractionJobSettings): string[] {
  return [
    "-map",
    "0:a:0",
    "-vn",
    "-sn",
    "-dn",
    "-ac",
    String(settings.channels),
    "-ar",
    String(settings.sampleRate),
    "-c:a",
    "pcm_s16le",
    "-f",
    "wav",
  ];
}

interface PreparedJob {
  readonly policy: MediaPathPolicy;
  readonly workDirectory: string;
  readonly outputPath: string;
}

/**
 * Checks every path before anything is written. The work directory must be inside the
 * temporary root; the final output must be inside the proxy root (or the temporary root
 * for extracted audio) and outside the work directory, which is deleted at the end.
 */
async function prepare(job: MediaWorkerJob): Promise<PreparedJob> {
  const policy = createProjectMediaPathPolicy(job.directories, { mediaRoots: job.mediaRoots });
  const workDirectory = await resolveStrictlyWithin(
    [job.directories.temporaryRoot],
    job.workDirectory,
    "The media job work directory must be inside the project's temporary folder.",
  );
  const outputRoot =
    job.settings.operation === "audio_extraction"
      ? job.directories.temporaryRoot
      : job.directories.proxyRoot;
  const outputPath = await resolveStrictlyWithin(
    [outputRoot],
    job.outputPath,
    job.settings.operation === "audio_extraction"
      ? "Extracted audio must be written inside the project's temporary folder."
      : "Proxy Media, thumbnails, and waveforms must be written inside the project's proxy folder.",
  );
  if (isWithinRoot(workDirectory, outputPath)) {
    throw pathRejected("The media job output must not be inside its work directory.");
  }
  return { policy, workDirectory, outputPath };
}

async function writeOutput(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    throw outputWriteError(error);
  }
}

/**
 * Runs one media job. FFmpeg reads the Source Asset and writes a partial file inside the
 * job's work directory; the finished file is then renamed into place, so readers never
 * see a partial output. The work directory is removed whether the job succeeds, fails,
 * or is cancelled. The Source Asset is never written.
 */
export async function runMediaJob(
  job: MediaWorkerJob,
  options: RunMediaJobOptions,
): Promise<MediaJobOutputV1> {
  const { media, signal } = options;
  throwIfCancelled(signal);
  await media.resolveExecutable("ffmpeg");
  const { policy, workDirectory, outputPath } = await prepare(job);
  const settings = job.settings;
  const report = (progress: MediaWorkerProgress): void => options.onProgress?.(progress);
  const ffmpegProgress =
    (phase: string, share: number) =>
    (progress: FfmpegProgress): void => {
      const percent = progressPercent(progress.outTimeUs, job.sourceDurationUs);
      if (percent === null) return;
      report({
        percent: Math.min(share, (percent * share) / 100),
        processedDurationUs:
          progress.outTimeUs === null ? null : Math.min(progress.outTimeUs, job.sourceDurationUs),
        phase,
      });
    };

  await writeOutput(async () => {
    await rm(workDirectory, { recursive: true, force: true });
    await mkdir(workDirectory, { recursive: true });
  });

  try {
    const partialPath = join(workDirectory, `output.partial${extname(outputPath) || ".bin"}`);
    const run = (outputOptions: string[], inputOptions: string[], phase: string, share: number) =>
      media.ffmpeg({
        policy,
        inputs: [{ path: job.inputPath, options: inputOptions }],
        outputs: [{ path: partialPath, options: outputOptions }],
        signal,
        limits: { timeoutMs: job.timeoutMs },
        onProgress: share > 0 ? ffmpegProgress(phase, share) : undefined,
      });

    const produce = async (): Promise<ProducedOutput> => {
      switch (settings.operation) {
        case "proxy":
          await run(proxyOptions(settings), [], "transcoding", 100);
          return {
            mimeType: "video/mp4",
            width: settings.width,
            height: settings.height,
            durationUs: job.sourceDurationUs,
          };
        case "thumbnail":
          await run(thumbnailOptions(settings), ["-ss", seconds(settings.atUs)], "extracting", 0);
          return {
            mimeType: "image/jpeg",
            width: settings.width,
            height: settings.height,
            durationUs: null,
          };
        case "audio_extraction":
          await run(audioExtractionOptions(settings), [], "extracting", 100);
          return {
            mimeType: "audio/wav",
            width: null,
            height: null,
            durationUs: job.sourceDurationUs,
          };
        case "waveform": {
          const rawPath = join(workDirectory, "samples.partial.raw");
          await media.ffmpeg({
            policy,
            inputs: [{ path: job.inputPath }],
            outputs: [{ path: rawPath, options: waveformOptions(settings) }],
            signal,
            limits: { timeoutMs: job.timeoutMs },
            onProgress: ffmpegProgress("decoding", WAVEFORM_DECODE_SHARE),
          });
          report({
            percent: WAVEFORM_DECODE_SHARE,
            processedDurationUs: job.sourceDurationUs,
            phase: "analyzing",
          });
          let peaks: Awaited<ReturnType<typeof computeWaveformPeaks>>;
          try {
            peaks = await computeWaveformPeaks(
              rawPath,
              settings.sampleRate,
              settings.samplesPerPixel,
              signal,
            );
          } catch (error) {
            throwIfCancelled(signal);
            throw outputWriteError(error);
          }
          await writeOutput(() => writeFile(partialPath, JSON.stringify(peaks), { flag: "wx" }));
          return {
            mimeType: "application/json",
            width: null,
            height: null,
            durationUs: job.sourceDurationUs,
          };
        }
      }
    };

    report({ percent: 0, processedDurationUs: 0, phase: "starting" });
    const { mimeType, width, height, durationUs } = await produce();

    throwIfCancelled(signal);
    let sizeBytes = 0;
    await writeOutput(async () => {
      sizeBytes = (await stat(partialPath)).size;
    });
    if (sizeBytes === 0) {
      throw new MediaWorkerJobError(
        MEDIA_WORKER_ERROR_CODES.outputEmpty,
        "FFmpeg finished without producing any output. The source may be shorter than expected or contain no usable stream.",
      );
    }
    await writeOutput(async () => {
      await mkdir(dirname(outputPath), { recursive: true });
      await rename(partialPath, outputPath);
    });

    report({ percent: 100, processedDurationUs: durationUs, phase: "completed" });
    return {
      uri: pathToFileURL(outputPath).href,
      mimeType,
      sizeBytes,
      width,
      height,
      durationUs,
    };
  } finally {
    await rm(workDirectory, { recursive: true, force: true }).catch(() => undefined);
  }
}
