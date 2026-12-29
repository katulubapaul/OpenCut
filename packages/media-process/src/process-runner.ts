import { spawn, type SpawnOptions } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import {
  MEDIA_PROCESS_ERROR_CODES,
  MediaProcessError,
  type MediaProcessDiagnostics,
  type MediaProcessErrorCode,
} from "./errors.js";
import type { MediaTool } from "./executables.js";
import { diagnosticTail, redactDiagnosticText, type RedactionContext } from "./redaction.js";

/** The subset of ChildProcess the runner uses. Tests supply a fake that implements it. */
export interface MediaChildProcess {
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  kill(signal?: NodeJS.Signals): boolean;
  once(event: "error", listener: (error: Error) => void): unknown;
  once(
    event: "close",
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
}

export type MediaSpawnFunction = (
  command: string,
  args: string[],
  options: SpawnOptions,
) => MediaChildProcess;

export const defaultSpawn: MediaSpawnFunction = (command, args, options) =>
  spawn(command, args, options);

/**
 * How to ask the process to stop before it is killed. FFmpeg finishes the current output
 * cleanly when it reads `q` on stdin. FFprobe has no interactive stop, so it receives
 * SIGTERM, which Windows treats as an immediate termination.
 */
export type GracefulStopMethod = "stdin-quit" | "terminate";

export interface RunMediaProcessOptions {
  readonly tool: MediaTool;
  readonly executablePath: string;
  readonly args: readonly string[];
  readonly environment: Readonly<Record<string, string>>;
  readonly timeoutMs: number;
  readonly gracefulStopTimeoutMs: number;
  readonly maxStdoutBytes: number;
  readonly maxStderrBytes: number;
  readonly gracefulStop: GracefulStopMethod;
  readonly redaction: RedactionContext;
  readonly signal?: AbortSignal | undefined;
  readonly spawn?: MediaSpawnFunction | undefined;
  /**
   * Streams standard output to the caller instead of buffering it. Streamed output is not
   * retained, does not count toward `maxStdoutBytes`, and the result's `stdout` is empty.
   * Used for `-progress pipe:1`, which writes a small block every half second for the
   * whole run. Exceptions thrown by the callback are ignored.
   */
  readonly onStdout?: ((chunk: Buffer) => void) | undefined;
  /**
   * Data written to standard input, following its backpressure, after which standard
   * input is closed. A process that reads data on stdin cannot be stopped with `q`, so it
   * is stopped with `terminate` whatever `gracefulStop` says. If the source throws, the
   * process is killed and the run fails with the source's error.
   */
  readonly stdinSource?: AsyncIterable<Uint8Array> | undefined;
}

export interface MediaProcessResult {
  readonly stdout: Buffer;
  /** Redacted tail of standard error from a successful run. */
  readonly stderrTail: string;
  readonly stderrTruncated: boolean;
}

/**
 * FFmpeg and FFprobe messages that mean the input is corrupt or in an unsupported
 * format. They are matched against stderr after a non-zero exit.
 */
const UNSUPPORTED_INPUT_PATTERNS: readonly RegExp[] = [
  /Invalid data found when processing input/i,
  /moov atom not found/i,
  /could not find codec parameters/i,
  /Unknown input format/i,
  /Format .* detected only with low score/i,
  /Decoder \(codec .*\) not found/i,
  /no decoder found/i,
  /Unsupported codec/i,
];

const STOP_MESSAGES = {
  cancelled: "The media process was cancelled.",
  timeout: "The media process exceeded its time limit and was stopped.",
  outputLimit: "The media process produced more output than allowed and was stopped.",
} as const;

type StopReason = keyof typeof STOP_MESSAGES;

const STOP_CODES: Readonly<Record<StopReason, MediaProcessErrorCode>> = {
  cancelled: MEDIA_PROCESS_ERROR_CODES.cancelled,
  timeout: MEDIA_PROCESS_ERROR_CODES.timeout,
  outputLimit: MEDIA_PROCESS_ERROR_CODES.outputLimitExceeded,
};

function validateArguments(options: RunMediaProcessOptions): string[] {
  if (options.executablePath.length === 0 || options.executablePath.includes("\0")) {
    throw new MediaProcessError(
      MEDIA_PROCESS_ERROR_CODES.binaryMissing,
      `The ${options.tool} executable path is invalid.`,
    );
  }
  const args: string[] = [];
  for (const arg of options.args) {
    if (typeof arg !== "string" || arg.includes("\0")) {
      throw new MediaProcessError(
        MEDIA_PROCESS_ERROR_CODES.invalidArgument,
        `A ${options.tool} argument is not a valid string.`,
      );
    }
    args.push(arg);
  }
  for (const limit of [
    options.timeoutMs,
    options.gracefulStopTimeoutMs,
    options.maxStdoutBytes,
    options.maxStderrBytes,
  ]) {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new TypeError("Media process limits must be positive integers.");
    }
  }
  return args;
}

function spawnErrorToMediaError(tool: MediaTool, error: unknown): MediaProcessError {
  const code = error instanceof Error && "code" in error ? String(error.code) : "";
  if (code === "ENOENT" || code === "EACCES" || code === "ENOEXEC") {
    return new MediaProcessError(
      MEDIA_PROCESS_ERROR_CODES.binaryMissing,
      `${tool} could not be started because the executable is missing or not executable.`,
    );
  }
  return new MediaProcessError(
    MEDIA_PROCESS_ERROR_CODES.spawnFailed,
    `${tool} could not be started by the operating system.`,
  );
}

/**
 * Runs ffmpeg or ffprobe without a shell, with an argument array and an allowlisted
 * environment. Enforces a timeout and output limits, supports AbortSignal cancellation
 * with a graceful stop followed by SIGKILL, and returns only redacted diagnostics.
 */
export function runMediaProcess(options: RunMediaProcessOptions): Promise<MediaProcessResult> {
  const args = validateArguments(options);
  const spawnProcess = options.spawn ?? defaultSpawn;
  const { tool, signal } = options;

  if (signal?.aborted === true) {
    return Promise.reject(new MediaProcessError(STOP_CODES.cancelled, STOP_MESSAGES.cancelled));
  }

  return new Promise<MediaProcessResult>((resolvePromise, rejectPromise) => {
    let child: MediaChildProcess;
    try {
      child = spawnProcess(options.executablePath, args, {
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: false,
        detached: false,
        env: { ...options.environment },
        stdio: [
          options.gracefulStop === "stdin-quit" || options.stdinSource !== undefined
            ? "pipe"
            : "ignore",
          "pipe",
          "pipe",
        ],
      });
    } catch (error) {
      rejectPromise(spawnErrorToMediaError(tool, error));
      return;
    }

    let settled = false;
    let stopReason: StopReason | null = null;
    let killTimer: NodeJS.Timeout | null = null;
    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBuffer = Buffer.alloc(0);
    let stderrTruncated = false;
    let sourceError: unknown = null;

    const diagnostics = (
      exitCode: number | null,
      exitSignal: NodeJS.Signals | null,
    ): MediaProcessDiagnostics => {
      const redacted = redactDiagnosticText(stderrBuffer.toString("utf8"), options.redaction);
      const tail = diagnosticTail(redacted);
      return {
        tool,
        exitCode,
        signal: exitSignal,
        stderrTail: tail.text,
        stderrTruncated: stderrTruncated || tail.truncated,
      };
    };

    const cleanup = (): void => {
      clearTimeout(timeoutTimer);
      if (killTimer !== null) {
        clearTimeout(killTimer);
      }
      signal?.removeEventListener("abort", onAbort);
    };

    const settle = (outcome: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      outcome();
    };

    const requestStop = (reason: StopReason): void => {
      if (stopReason !== null || settled) {
        return;
      }
      stopReason = reason;
      const stdin = child.stdin;
      if (
        options.gracefulStop === "stdin-quit" &&
        options.stdinSource === undefined &&
        stdin !== null &&
        stdin.writable
      ) {
        stdin.write("q");
        stdin.end();
      } else {
        child.kill("SIGTERM");
      }
      killTimer = setTimeout(() => {
        child.kill("SIGKILL");
      }, options.gracefulStopTimeoutMs);
    };

    function onAbort(): void {
      requestStop("cancelled");
    }

    const timeoutTimer = setTimeout(() => requestStop("timeout"), options.timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });

    // A process that exits before reading stdin causes EPIPE; the close handler reports it.
    child.stdin?.on("error", () => undefined);

    const source = options.stdinSource;
    const input = child.stdin;
    if (source !== undefined && input !== null) {
      void (async () => {
        try {
          for await (const chunk of source) {
            if (settled || stopReason !== null || input.destroyed) return;
            if (!input.write(chunk)) {
              await new Promise<void>((resolveDrain) => {
                const done = () => {
                  input.off("drain", done);
                  input.off("close", done);
                  resolveDrain();
                };
                input.on("drain", done);
                input.on("close", done);
              });
            }
          }
          if (!input.destroyed) input.end();
        } catch (error) {
          sourceError = error;
          child.kill("SIGKILL");
        }
      })();
    }

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stopReason !== null) {
        return;
      }
      if (options.onStdout !== undefined) {
        try {
          options.onStdout(chunk);
        } catch {
          // A failing observer must not change the outcome of the process.
        }
        return;
      }
      stdoutBytes += chunk.length;
      if (stdoutBytes > options.maxStdoutBytes) {
        requestStop("outputLimit");
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBuffer = Buffer.concat([stderrBuffer, chunk]);
      if (stderrBuffer.length > options.maxStderrBytes) {
        stderrBuffer = stderrBuffer.subarray(stderrBuffer.length - options.maxStderrBytes);
        stderrTruncated = true;
      }
    });

    child.once("error", (error: Error) => {
      settle(() => rejectPromise(spawnErrorToMediaError(tool, error)));
    });

    child.once("close", (code: number | null, exitSignal: NodeJS.Signals | null) => {
      settle(() => {
        const details = diagnostics(code, exitSignal);
        if (sourceError !== null) {
          rejectPromise(sourceError);
          return;
        }
        if (stopReason !== null) {
          rejectPromise(
            new MediaProcessError(STOP_CODES[stopReason], STOP_MESSAGES[stopReason], details),
          );
          return;
        }
        if (code === 0) {
          resolvePromise({
            stdout: Buffer.concat(stdoutChunks),
            stderrTail: details.stderrTail,
            stderrTruncated: details.stderrTruncated,
          });
          return;
        }
        const stderrText = stderrBuffer.toString("utf8");
        if (UNSUPPORTED_INPUT_PATTERNS.some((pattern) => pattern.test(stderrText))) {
          rejectPromise(
            new MediaProcessError(
              MEDIA_PROCESS_ERROR_CODES.unsupportedInput,
              "The media file is corrupt or uses a format OpenCut cannot decode.",
              details,
            ),
          );
          return;
        }
        rejectPromise(
          new MediaProcessError(
            MEDIA_PROCESS_ERROR_CODES.nonZeroExit,
            exitSignal === null
              ? `${tool} exited with status ${String(code)}.`
              : `${tool} was terminated by ${exitSignal}.`,
            details,
          ),
        );
      });
    });
  });
}
