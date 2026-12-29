import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";

import {
  readServiceReadyMessage,
  SERVICE_SHUTDOWN_MESSAGE,
  type ServiceReadyMessage,
  type ServiceShutdownMessage,
} from "@opencut/local-service/parent-messages";

/*
 * Runs the Local Service as a child process of the desktop app and supervises it: waits
 * for it to say where it listens, asks it to stop when the app quits, and reports when it
 * ends on its own. The service is the same program `npm start` runs; only the way the
 * editor window is opened differs.
 */

export type SpawnService = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcess;

export interface StartServiceOptions {
  /** The program that runs the service: Node, or Electron with ELECTRON_RUN_AS_NODE=1. */
  readonly execPath: string;
  /** The service's `dist/main.js`. */
  readonly entryPath: string;
  readonly env: NodeJS.ProcessEnv;
  /** How long to wait for the ready message. */
  readonly readyTimeoutMs?: number;
  /** Receives each line the service writes, for the app's log. */
  readonly onOutput?: (line: string) => void;
  readonly spawn?: SpawnService;
}

export interface ServiceExit {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface RunningService {
  readonly ready: ServiceReadyMessage;
  /** Resolves when the service ends, whether asked to or not. */
  readonly exited: Promise<ServiceExit>;
  /**
   * Asks the service to stop and waits up to `timeoutMs` for it to finish saving. It is
   * killed if it has not ended by then.
   */
  stop(timeoutMs?: number): Promise<ServiceExit>;
  /** The service's last lines of output, for an error message. */
  recentOutput(): string[];
}

export class ServiceStartError extends Error {
  public readonly output: readonly string[];
  public constructor(message: string, output: readonly string[]) {
    super(message);
    this.name = "ServiceStartError";
    this.output = output;
  }
}

const DEFAULT_READY_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_TIMEOUT_MS = 15_000;
const KEPT_OUTPUT_LINES = 40;

export function startLocalService(options: StartServiceOptions): Promise<RunningService> {
  const spawn = options.spawn ?? nodeSpawn;
  const output: string[] = [];
  const remember = (line: string) => {
    output.push(line);
    if (output.length > KEPT_OUTPUT_LINES) output.shift();
    options.onOutput?.(line);
  };

  const child = spawn(options.execPath, [options.entryPath], {
    env: options.env,
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    windowsHide: true,
  });
  for (const stream of [child.stdout, child.stderr]) {
    let pending = "";
    stream?.setEncoding("utf8");
    stream?.on("data", (chunk: string) => {
      const lines = (pending + chunk).split(/\r?\n/);
      pending = lines.pop() ?? "";
      for (const line of lines) if (line.length > 0) remember(line);
    });
  }

  const exited = new Promise<ServiceExit>((resolve) => {
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });

  return new Promise<RunningService>((resolve, reject) => {
    let settled = false;
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      reject(new ServiceStartError(message, [...output]));
    };

    const timer = setTimeout(
      () => fail("OpenCut's local service did not start in time."),
      options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
    );

    child.once("error", (error) =>
      fail(`OpenCut's local service could not be started: ${error.message}`),
    );
    void exited.then(({ code, signal }) =>
      fail(
        `OpenCut's local service stopped while starting (${
          signal === null ? `exit code ${String(code)}` : `signal ${signal}`
        }).`,
      ),
    );

    child.on("message", (message: unknown) => {
      const ready = readServiceReadyMessage(message);
      if (ready === null || settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        ready,
        exited,
        recentOutput: () => [...output],
        stop: (timeoutMs = DEFAULT_STOP_TIMEOUT_MS) => stopService(child, exited, timeoutMs),
      });
    });
  });
}

async function stopService(
  child: ChildProcess,
  exited: Promise<ServiceExit>,
  timeoutMs: number,
): Promise<ServiceExit> {
  if (child.exitCode !== null || child.signalCode !== null) return exited;
  const request: ServiceShutdownMessage = { type: SERVICE_SHUTDOWN_MESSAGE };
  if (child.connected) {
    child.send(request);
  } else {
    child.kill("SIGTERM");
  }
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), timeoutMs);
  });
  const outcome = await Promise.race([exited, late]);
  clearTimeout(timer);
  if (outcome === "late") {
    child.kill("SIGKILL");
  }
  return exited;
}
