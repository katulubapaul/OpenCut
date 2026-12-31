import { stat } from "node:fs/promises";

import {
  buildMinimalEnvironment,
  type EnvironmentSource,
  environmentValuesForRedaction,
} from "./environment.js";
import { MEDIA_PROCESS_ERROR_CODES, MediaProcessError } from "./errors.js";
import { type MediaTool, resolveMediaExecutable } from "./executables.js";
import { createFfmpegProgressParser, type FfmpegProgress } from "./ffmpeg-progress.js";
import { type MediaProbe, parseFfprobeJson } from "./ffprobe-parser.js";
import {
  canonicalRedactionRoots,
  type MediaPathPolicy,
  resolveMediaInputPath,
  resolveMediaOutputPath,
} from "./paths.js";
import {
  type GracefulStopMethod,
  type MediaProcessResult,
  type MediaSpawnFunction,
  runMediaProcess,
} from "./process-runner.js";
import type { RedactionContext } from "./redaction.js";

export interface MediaProcessLimits {
  readonly timeoutMs: number;
  readonly gracefulStopTimeoutMs: number;
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
}

export const DEFAULT_FFPROBE_LIMITS: MediaProcessLimits = Object.freeze({
  timeoutMs: 30_000,
  gracefulStopTimeoutMs: 2_000,
  maxStdoutBytes: 4 * 1024 * 1024,
  maxStderrBytes: 64 * 1024,
});

export const DEFAULT_FFMPEG_LIMITS: MediaProcessLimits = Object.freeze({
  timeoutMs: 2 * 60 * 60 * 1_000,
  gracefulStopTimeoutMs: 5_000,
  maxStdoutBytes: 1024 * 1024,
  maxStderrBytes: 256 * 1024,
});

export interface MediaProcessConfig {
  /** Absolute path to ffmpeg. When omitted, PATH from `environment` is searched. */
  readonly ffmpegPath?: string | undefined;
  /** Absolute path to ffprobe. When omitted, PATH from `environment` is searched. */
  readonly ffprobePath?: string | undefined;
  /**
   * The parent environment. Only an allowlist (PATH, SYSTEMROOT, and temp directories)
   * reaches the child; every value is also removed from diagnostics. Defaults to process.env.
   */
  readonly environment?: EnvironmentSource | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  /** Replaces child_process.spawn. Intended for tests. */
  readonly spawn?: MediaSpawnFunction | undefined;
}

export interface CallOptions {
  readonly signal?: AbortSignal | undefined;
  readonly limits?: Partial<MediaProcessLimits> | undefined;
}

export interface ProbeRequest extends CallOptions {
  readonly policy: MediaPathPolicy;
  readonly inputPath: string;
}

export interface FfmpegInputSpec {
  readonly path: string;
  /** Input options placed before `-i`, for example `["-ss", "1.5"]`. */
  readonly options?: readonly string[] | undefined;
}

export interface FfmpegOutputSpec {
  readonly path: string;
  /** Output options placed before the output path, for example `["-c:v", "libx264"]`. */
  readonly options?: readonly string[] | undefined;
}

export interface FfmpegRequest extends CallOptions {
  readonly policy: MediaPathPolicy;
  readonly inputs: readonly FfmpegInputSpec[];
  readonly outputs: readonly FfmpegOutputSpec[];
  /** Global options placed after the adapter's defaults. */
  readonly globalOptions?: readonly string[] | undefined;
  /** Overwrite existing outputs (`-y`). Defaults to false (`-n`). */
  readonly overwrite?: boolean | undefined;
  /**
   * Receives parsed progress blocks. When set, the adapter itself adds `-progress pipe:1`
   * (callers cannot pass `-progress`) and streams standard output to the parser.
   */
  readonly onProgress?: ((progress: FfmpegProgress) => void) | undefined;
  /**
   * Raw RGBA video written to FFmpeg's standard input, as the first input (`0:v`), before
   * the file inputs. Frames are `width * height * 4` bytes each, at `fps`. The process is
   * then stopped by termination rather than `q`, as stdin carries the frames.
   */
  readonly rawVideoInput?: RawVideoInput | undefined;
}

export interface RawVideoInput {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly frames: AsyncIterable<Uint8Array>;
}

export interface FfmpegResult {
  /** Canonical output paths in request order. */
  readonly outputPaths: readonly string[];
  readonly stderrTail: string;
  readonly stderrTruncated: boolean;
}

export interface MediaProcessAdapters {
  probe(request: ProbeRequest): Promise<MediaProbe>;
  ffmpeg(request: FfmpegRequest): Promise<FfmpegResult>;
  /** Resolves the executable path, throwing MEDIA_BINARY_MISSING when unavailable. */
  resolveExecutable(tool: MediaTool): Promise<string>;
}

/**
 * Options that would read or write files the path policy has not checked, or that the
 * adapter controls itself. `-/name` loads an option value from a file in FFmpeg 7+.
 */
const FORBIDDEN_OPTIONS = new Set([
  "-i",
  "-y",
  "-n",
  "-protocol_whitelist",
  "-protocol_blacklist",
  "-filter_script",
  "-filter_complex_script",
  "-attach",
  "-dump_attachment",
  "-passlogfile",
  "-progress",
  "-report",
  "-vstats_file",
  "-sdp_file",
  "-stdin",
  "-nostdin",
]);

function validateOptionTokens(tokens: readonly string[] | undefined): readonly string[] {
  const values = tokens ?? [];
  for (const token of values) {
    if (typeof token !== "string" || token.includes("\0")) {
      throw new MediaProcessError(
        MEDIA_PROCESS_ERROR_CODES.invalidArgument,
        "FFmpeg options must be strings without null characters.",
      );
    }
    const name = token.split(":")[0] ?? token;
    if (FORBIDDEN_OPTIONS.has(token) || FORBIDDEN_OPTIONS.has(name) || token.startsWith("-/")) {
      throw new MediaProcessError(
        MEDIA_PROCESS_ERROR_CODES.invalidArgument,
        "An FFmpeg option that reads or writes unchecked files or controls process behavior was rejected.",
      );
    }
  }
  return values;
}

/**
 * The `file:` prefix stops FFmpeg from interpreting a path as another protocol, and the
 * per-input protocol whitelist prevents demuxers from opening network or pipe URLs.
 */
function fileUrlArgument(canonicalPath: string): string {
  return `file:${canonicalPath}`;
}

const INPUT_PROTOCOL_OPTIONS = ["-protocol_whitelist", "file"] as const;

/** Machine-readable progress on standard output; the adapter owns this option. */
const PROGRESS_OPTIONS = ["-progress", "pipe:1"] as const;

function mergeLimits(
  defaults: MediaProcessLimits,
  overrides: Partial<MediaProcessLimits> | undefined,
): MediaProcessLimits {
  return { ...defaults, ...(overrides ?? {}) };
}

export function createMediaProcessAdapters(config: MediaProcessConfig = {}): MediaProcessAdapters {
  const environmentSource = config.environment ?? process.env;
  const platform = config.platform ?? process.platform;
  const childEnvironment = buildMinimalEnvironment(environmentSource, platform);

  const resolveExecutable = (tool: MediaTool): Promise<string> =>
    resolveMediaExecutable(tool, {
      explicitPath: tool === "ffmpeg" ? config.ffmpegPath : config.ffprobePath,
      environment: environmentSource,
      platform,
    });

  const redactionContext = async (
    policy: MediaPathPolicy,
    executablePath: string,
  ): Promise<RedactionContext> => {
    return {
      roots: await canonicalRedactionRoots(policy),
      values: [executablePath, ...environmentValuesForRedaction(environmentSource)],
      platform,
    };
  };

  const run = async (
    tool: MediaTool,
    policy: MediaPathPolicy,
    args: readonly string[],
    limits: MediaProcessLimits,
    gracefulStop: GracefulStopMethod,
    signal: AbortSignal | undefined,
    onStdout?: (chunk: Buffer) => void,
    stdinSource?: AsyncIterable<Uint8Array>,
  ): Promise<MediaProcessResult> => {
    const executablePath = await resolveExecutable(tool);
    return runMediaProcess({
      tool,
      executablePath,
      args,
      environment: childEnvironment,
      ...limits,
      gracefulStop,
      redaction: await redactionContext(policy, executablePath),
      signal,
      spawn: config.spawn,
      onStdout,
      stdinSource,
    });
  };

  return {
    resolveExecutable,

    async probe(request) {
      const inputPath = await resolveMediaInputPath(request.policy, request.inputPath);
      const sizeBytes = (await stat(inputPath)).size;
      const result = await run(
        "ffprobe",
        request.policy,
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-print_format",
          "json",
          "-show_format",
          "-show_streams",
          ...INPUT_PROTOCOL_OPTIONS,
          "-i",
          fileUrlArgument(inputPath),
        ],
        mergeLimits(DEFAULT_FFPROBE_LIMITS, request.limits),
        "terminate",
        request.signal,
      );
      return parseFfprobeJson(result.stdout.toString("utf8"), sizeBytes);
    },

    async ffmpeg(request) {
      const raw = request.rawVideoInput;
      if (
        raw !== undefined &&
        ![raw.width, raw.height, raw.fps].every(
          (value) => Number.isSafeInteger(value) && value > 0 && value <= 16_384,
        )
      ) {
        throw new MediaProcessError(
          MEDIA_PROCESS_ERROR_CODES.invalidArgument,
          "Raw video input needs a positive whole width, height, and frame rate.",
        );
      }
      // A filter graph can make every frame and sample itself (a timeline of titles only:
      // a colour canvas and silence), so it needs no input file.
      const generated = (request.globalOptions ?? []).includes("-filter_complex");
      if (
        (request.inputs.length === 0 && raw === undefined && !generated) ||
        request.outputs.length === 0
      ) {
        throw new MediaProcessError(
          MEDIA_PROCESS_ERROR_CODES.invalidArgument,
          "An FFmpeg invocation requires at least one input and one output.",
        );
      }
      const globalOptions = validateOptionTokens(request.globalOptions);

      const inputArgs: string[] =
        raw === undefined
          ? []
          : [
              ...["-f", "rawvideo", "-pix_fmt", "rgba"],
              ...["-s", `${String(raw.width)}x${String(raw.height)}`, "-r", String(raw.fps)],
              ...["-i", "pipe:0"],
            ];
      const inputPaths: string[] = [];
      for (const input of request.inputs) {
        const options = validateOptionTokens(input.options);
        const path = await resolveMediaInputPath(request.policy, input.path);
        inputPaths.push(path);
        inputArgs.push(...options, ...INPUT_PROTOCOL_OPTIONS, "-i", fileUrlArgument(path));
      }

      const outputArgs: string[] = [];
      const outputPaths: string[] = [];
      for (const output of request.outputs) {
        const options = validateOptionTokens(output.options);
        const path = await resolveMediaOutputPath(request.policy, output.path);
        const collides = [...inputPaths, ...outputPaths].some((existing) =>
          platform === "win32" ? existing.toLowerCase() === path.toLowerCase() : existing === path,
        );
        if (collides) {
          throw new MediaProcessError(
            MEDIA_PROCESS_ERROR_CODES.pathRejected,
            "An FFmpeg output must not overwrite one of its inputs or another output.",
          );
        }
        outputPaths.push(path);
        outputArgs.push(...options, fileUrlArgument(path));
      }

      const onProgress = request.onProgress;
      const result = await run(
        "ffmpeg",
        request.policy,
        [
          "-hide_banner",
          "-nostats",
          "-loglevel",
          "error",
          request.overwrite === true ? "-y" : "-n",
          ...(onProgress === undefined ? [] : PROGRESS_OPTIONS),
          ...globalOptions,
          ...inputArgs,
          ...outputArgs,
        ],
        mergeLimits(DEFAULT_FFMPEG_LIMITS, request.limits),
        raw === undefined ? "stdin-quit" : "terminate",
        request.signal,
        onProgress === undefined ? undefined : createFfmpegProgressParser(onProgress),
        raw?.frames,
      );
      return {
        outputPaths,
        stderrTail: result.stderrTail,
        stderrTruncated: result.stderrTruncated,
      };
    },
  };
}
