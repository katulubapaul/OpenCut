import type { SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { finished } from "node:stream/promises";

import type { MediaChildProcess, MediaSpawnFunction } from "../process-runner.js";

/** A scriptable child process for adapter tests. It never starts a real process. */
export class FakeChildProcess extends EventEmitter implements MediaChildProcess {
  public readonly stdin: PassThrough | null;
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public readonly killSignals: (NodeJS.Signals | undefined)[] = [];
  public stdinText = "";
  /** Called for every kill(). The default exits immediately with the signal. */
  public onKill: (signal: NodeJS.Signals | undefined) => void = (signal) => {
    void this.exit(null, signal ?? "SIGTERM");
  };
  private exited = false;

  public constructor(withStdin: boolean) {
    super();
    this.stdin = withStdin ? new PassThrough() : null;
    this.stdin?.on("data", (chunk: Buffer) => {
      this.stdinText += chunk.toString("utf8");
    });
  }

  public kill(signal?: NodeJS.Signals): boolean {
    this.killSignals.push(signal);
    this.onKill(signal);
    return true;
  }

  /** Ends stdout and stderr, waits for the runner to drain them, then emits close. */
  public async exit(code: number | null, signal: NodeJS.Signals | null = null): Promise<void> {
    if (this.exited) {
      return;
    }
    this.exited = true;
    this.stdout.end();
    this.stderr.end();
    await Promise.all([finished(this.stdout), finished(this.stderr)]);
    this.emit("close", code, signal);
  }
}

export interface FakeSpawnCall {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: SpawnOptions;
  readonly child: FakeChildProcess;
}

export type FakeProcessScript = (child: FakeChildProcess, call: FakeSpawnCall) => void;

/**
 * Creates a spawn replacement that records every call. The script runs on the next
 * macrotask, after the runner has attached its listeners.
 */
export function createFakeSpawn(script: FakeProcessScript): {
  readonly spawn: MediaSpawnFunction;
  readonly calls: FakeSpawnCall[];
} {
  const calls: FakeSpawnCall[] = [];
  const spawn: MediaSpawnFunction = (command, args, options) => {
    const stdio = Array.isArray(options.stdio) ? options.stdio : [];
    const child = new FakeChildProcess(stdio[0] === "pipe");
    const call: FakeSpawnCall = { command, args: [...args], options, child };
    calls.push(call);
    setImmediate(() => script(child, call));
    return child;
  };
  return { spawn, calls };
}

/** A spawn replacement that fails like a missing executable. */
export function createMissingBinarySpawn(): MediaSpawnFunction {
  return (_command, _args, options) => {
    const child = new FakeChildProcess(Array.isArray(options.stdio) && options.stdio[0] === "pipe");
    setImmediate(() => {
      const error = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
      child.emit("error", error);
    });
    return child;
  };
}
