/** Variables FFmpeg needs on Windows. SYSTEMROOT is required for DLL and runtime loading. */
const WINDOWS_ALLOWED_VARIABLES = ["SYSTEMROOT", "WINDIR", "PATH", "TEMP", "TMP"] as const;
const POSIX_ALLOWED_VARIABLES = ["PATH", "TMPDIR"] as const;

/** Fixed values added to every media process environment. */
const FIXED_VARIABLES: Readonly<Record<string, string>> = Object.freeze({
  AV_LOG_FORCE_NOCOLOR: "1",
});

export type EnvironmentSource = Readonly<Record<string, string | undefined>>;

/**
 * Reads an environment variable. Windows variable names are case-insensitive, so a
 * plain object such as `{ Path: "..." }` must still match `PATH`.
 */
export function readEnvironmentVariable(
  source: EnvironmentSource,
  name: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform !== "win32") {
    return source[name];
  }
  const upper = name.toUpperCase();
  for (const [key, value] of Object.entries(source)) {
    if (key.toUpperCase() === upper && value !== undefined) {
      return value;
    }
  }
  return undefined;
}

/**
 * Builds the allowlisted environment for FFmpeg and FFprobe. Nothing outside the allowlist
 * is forwarded, so API keys, tokens, and session secrets never reach the child process.
 */
export function buildMinimalEnvironment(
  source: EnvironmentSource = process.env,
  platform: NodeJS.Platform = process.platform,
): Readonly<Record<string, string>> {
  const allowed = platform === "win32" ? WINDOWS_ALLOWED_VARIABLES : POSIX_ALLOWED_VARIABLES;
  const environment: Record<string, string> = {};
  for (const name of allowed) {
    const value = readEnvironmentVariable(source, name, platform);
    if (value !== undefined && value.length > 0 && !value.includes("\0")) {
      environment[name] = value;
    }
  }
  return Object.freeze({ ...environment, ...FIXED_VARIABLES });
}

/** Minimum length of an environment value that diagnostics redaction will replace. */
const MIN_REDACTED_VALUE_LENGTH = 6;

/**
 * Returns environment values that must never appear in diagnostics, longest first so
 * that overlapping values are replaced completely.
 */
export function environmentValuesForRedaction(source: EnvironmentSource): readonly string[] {
  const values = new Set<string>();
  for (const value of Object.values(source)) {
    if (value !== undefined && value.length >= MIN_REDACTED_VALUE_LENGTH) {
      values.add(value);
    }
  }
  return [...values].sort((left, right) => right.length - left.length);
}

/**
 * Variables a worker process needs to run on the same Node.js as its parent. In the
 * desktop app, Node.js is Electron's (`ELECTRON_RUN_AS_NODE=1`): without the variable, a
 * forked worker would start as a second copy of the app instead. Electron's program also
 * loads system libraries, so a library path the app was given (as some Linux packages
 * do) is kept. FFmpeg never gets these.
 */
export function nodeRuntimeVariables(
  versions: Readonly<Record<string, string | undefined>> = process.versions,
  source: EnvironmentSource = process.env,
): Readonly<Record<string, string>> {
  if (versions.electron === undefined || source.ELECTRON_RUN_AS_NODE !== "1") return {};
  const libraryPath = source.LD_LIBRARY_PATH;
  return libraryPath === undefined || libraryPath === "" || libraryPath.includes("\0")
    ? { ELECTRON_RUN_AS_NODE: "1" }
    : { ELECTRON_RUN_AS_NODE: "1", LD_LIBRARY_PATH: libraryPath };
}
