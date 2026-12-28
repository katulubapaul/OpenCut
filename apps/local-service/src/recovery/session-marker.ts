import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { writeFileAtomic, type AtomicWriteFileSystem } from "@opencut/project-store/snapshots";

/*
 * Clean-shutdown marker. Each launch writes `session.json` in the data root with state
 * `active`; graceful shutdown rewrites it with state `clean` after pending autosaves are
 * flushed. A launch that finds an `active` (or unreadable) marker knows the previous
 * session ended unexpectedly. The marker also carries the projects whose recovery offer
 * the Creator has not answered yet, so an offer survives a later clean restart.
 */

export const SESSION_MARKER_FILE = "session.json";
export const SESSION_MARKER_FORMAT = "opencut.session-marker";
export const SESSION_MARKER_FORMAT_VERSION = 1;

export type SessionMarkerState = "active" | "clean";

export interface SessionMarker {
  readonly format: typeof SESSION_MARKER_FORMAT;
  readonly formatVersion: typeof SESSION_MARKER_FORMAT_VERSION;
  readonly sessionId: string;
  readonly state: SessionMarkerState;
  readonly startedAt: string;
  readonly endedAt: string | null;
  /** Projects with an unanswered recovery offer, sorted. */
  readonly pendingRecoveryProjectIds: readonly string[];
}

/**
 * How the previous session ended. `unclean` covers both an `active` marker and a marker
 * that exists but cannot be read, because a crash during the marker write is still a crash.
 */
export type PreviousSessionOutcome = "none" | "clean" | "unclean";

export interface PreviousSession {
  readonly outcome: PreviousSessionOutcome;
  readonly startedAt: string | null;
  readonly pendingRecoveryProjectIds: readonly string[];
}

export interface SessionMarkerOptions {
  readonly dataRoot: string;
  readonly sessionId: string;
  readonly now?: () => Date;
  /** File operations for atomic writes. Tests substitute failing implementations. */
  readonly fs?: AtomicWriteFileSystem;
}

const PROJECT_ID_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,127})$/;
const MARKER_KEYS = [
  "format",
  "formatVersion",
  "sessionId",
  "state",
  "startedAt",
  "endedAt",
  "pendingRecoveryProjectIds",
] as const;

function isMissingFile(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

/** Parses marker file contents. Returns null for anything that is not a well-formed marker. */
export function parseSessionMarker(contents: string): SessionMarker | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (keys.length !== MARKER_KEYS.length || !MARKER_KEYS.every((key) => key in record)) {
    return null;
  }
  const pending = record.pendingRecoveryProjectIds;
  if (
    record.format !== SESSION_MARKER_FORMAT ||
    record.formatVersion !== SESSION_MARKER_FORMAT_VERSION ||
    typeof record.sessionId !== "string" ||
    record.sessionId.length === 0 ||
    (record.state !== "active" && record.state !== "clean") ||
    !isIsoTimestamp(record.startedAt) ||
    !(record.endedAt === null || isIsoTimestamp(record.endedAt)) ||
    !Array.isArray(pending) ||
    !pending.every((id) => typeof id === "string" && PROJECT_ID_PATTERN.test(id))
  ) {
    return null;
  }
  return {
    format: SESSION_MARKER_FORMAT,
    formatVersion: SESSION_MARKER_FORMAT_VERSION,
    sessionId: record.sessionId,
    state: record.state,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    pendingRecoveryProjectIds: [...new Set(pending as string[])].sort(),
  };
}

export function sessionMarkerPath(dataRoot: string): string {
  return join(dataRoot, SESSION_MARKER_FILE);
}

/** Reads the marker left by the previous launch without changing it. */
export async function readPreviousSession(dataRoot: string): Promise<PreviousSession> {
  let contents: string;
  try {
    contents = await readFile(sessionMarkerPath(dataRoot), "utf8");
  } catch (error) {
    if (isMissingFile(error)) {
      return { outcome: "none", startedAt: null, pendingRecoveryProjectIds: [] };
    }
    // An unreadable marker cannot prove a clean exit.
    return { outcome: "unclean", startedAt: null, pendingRecoveryProjectIds: [] };
  }
  const marker = parseSessionMarker(contents);
  if (marker === null) {
    return { outcome: "unclean", startedAt: null, pendingRecoveryProjectIds: [] };
  }
  return {
    outcome: marker.state === "clean" ? "clean" : "unclean",
    startedAt: marker.startedAt,
    pendingRecoveryProjectIds: marker.pendingRecoveryProjectIds,
  };
}

/**
 * The marker of the current launch. `start` records the session as active; `markClean`
 * records a graceful exit. Writes are atomic and serialized, so the file always holds one
 * complete marker.
 */
export class SessionMarkerWriter {
  readonly #path: string;
  readonly #sessionId: string;
  readonly #now: () => Date;
  readonly #fs: AtomicWriteFileSystem | undefined;
  #startedAt: string | null = null;
  #state: SessionMarkerState = "active";
  #endedAt: string | null = null;
  #pending: readonly string[] = [];
  #queue: Promise<void> = Promise.resolve();

  public constructor(options: SessionMarkerOptions) {
    this.#path = sessionMarkerPath(options.dataRoot);
    this.#sessionId = options.sessionId;
    this.#now = options.now ?? (() => new Date());
    this.#fs = options.fs;
  }

  public get state(): SessionMarkerState {
    return this.#state;
  }

  /** Writes the `active` marker for this launch. */
  public start(pendingRecoveryProjectIds: readonly string[] = []): Promise<void> {
    this.#startedAt = this.#now().toISOString();
    this.#state = "active";
    this.#endedAt = null;
    this.#pending = [...new Set(pendingRecoveryProjectIds)].sort();
    return this.#write();
  }

  /** Replaces the set of projects whose recovery offer is still unanswered. */
  public setPendingRecovery(projectIds: readonly string[]): Promise<void> {
    this.#pending = [...new Set(projectIds)].sort();
    return this.#startedAt === null ? Promise.resolve() : this.#write();
  }

  /** Records a graceful exit. Call after pending autosaves have been written. */
  public markClean(): Promise<void> {
    if (this.#startedAt === null) return Promise.resolve();
    this.#state = "clean";
    this.#endedAt = this.#now().toISOString();
    return this.#write();
  }

  #write(): Promise<void> {
    const marker: SessionMarker = {
      format: SESSION_MARKER_FORMAT,
      formatVersion: SESSION_MARKER_FORMAT_VERSION,
      sessionId: this.#sessionId,
      state: this.#state,
      startedAt: this.#startedAt ?? this.#now().toISOString(),
      endedAt: this.#endedAt,
      pendingRecoveryProjectIds: this.#pending,
    };
    const contents = `${JSON.stringify(marker)}\n`;
    const run = () =>
      writeFileAtomic(this.#path, contents, this.#fs === undefined ? {} : { fs: this.#fs });
    const result = this.#queue.then(run, run);
    this.#queue = result.catch(() => undefined);
    return result;
  }
}
