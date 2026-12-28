import { realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { MEDIA_PROCESS_ERROR_CODES, MediaProcessError } from "./errors.js";

/**
 * The project directory layout from @opencut/project-store (ProjectDirectoryPaths) is
 * structurally compatible with this interface, so callers pass it straight through.
 */
export interface ProjectMediaDirectories {
  readonly projectRoot: string;
  readonly temporaryRoot: string;
  readonly proxyRoot: string;
  readonly renderOutputRoot: string;
}

/** A root directory and the placeholder that replaces it in redacted diagnostics. */
export interface RedactionRoot {
  readonly path: string;
  readonly label: string;
}

/**
 * Directories a media process may read from and write to. Every path must be absolute.
 * Inputs must resolve inside `inputRoots`; outputs must resolve inside `outputRoots`.
 */
export interface MediaPathPolicy {
  readonly inputRoots: readonly string[];
  readonly outputRoots: readonly string[];
  readonly redactionRoots: readonly RedactionRoot[];
}

export const PROJECT_ROOT_LABEL = "<project>";
export const MEDIA_ROOT_LABEL = "<media>";

/**
 * Builds the standard policy for one Project. Processes may read anything under the
 * project root plus any registered media roots, and may write only to the temporary,
 * proxy, and render output roots. The snapshot root is never writable by media tools.
 */
export function createProjectMediaPathPolicy(
  directories: ProjectMediaDirectories,
  options: { readonly mediaRoots?: readonly string[] } = {},
): MediaPathPolicy {
  const mediaRoots = options.mediaRoots ?? [];
  for (const root of [
    directories.projectRoot,
    directories.temporaryRoot,
    directories.proxyRoot,
    directories.renderOutputRoot,
    ...mediaRoots,
  ]) {
    if (!isAbsolute(root)) {
      throw new TypeError("Media path policy roots must be absolute paths.");
    }
  }

  return Object.freeze({
    inputRoots: Object.freeze([directories.projectRoot, ...mediaRoots]),
    outputRoots: Object.freeze([
      directories.temporaryRoot,
      directories.proxyRoot,
      directories.renderOutputRoot,
    ]),
    redactionRoots: Object.freeze([
      { path: directories.projectRoot, label: PROJECT_ROOT_LABEL },
      ...mediaRoots.map((path) => ({ path, label: MEDIA_ROOT_LABEL })),
    ]),
  });
}

function pathRejected(message: string): MediaProcessError {
  return new MediaProcessError(MEDIA_PROCESS_ERROR_CODES.pathRejected, message);
}

const URI_SCHEME_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]+):/;

/**
 * Converts an absolute path or file: URI into an absolute filesystem path. Relative
 * paths and other URI schemes are rejected. Single-letter "schemes" are drive letters.
 */
export function toAbsoluteFilesystemPath(pathOrUri: string): string {
  if (typeof pathOrUri !== "string" || pathOrUri.length === 0) {
    throw pathRejected("A media file path is required.");
  }
  if (pathOrUri.includes("\0")) {
    throw pathRejected("Media file paths must not contain null characters.");
  }

  let filesystemPath = pathOrUri;
  const scheme = URI_SCHEME_PATTERN.exec(pathOrUri)?.[1];
  if (scheme !== undefined) {
    if (scheme.toLowerCase() !== "file") {
      throw pathRejected("Only local file paths and file: URIs are supported for media files.");
    }
    try {
      filesystemPath = fileURLToPath(pathOrUri);
    } catch {
      throw pathRejected("The file: URI is not a valid local path.");
    }
  }

  if (!isAbsolute(filesystemPath)) {
    throw pathRejected("Media file paths must be absolute.");
  }
  return resolve(filesystemPath);
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/**
 * Resolves symbolic links for the deepest existing ancestor and re-appends segments that
 * do not exist yet. Mirrors apps/local-service/src/paths.ts so symlink and junction
 * escapes are caught for both existing inputs and not-yet-created outputs.
 */
export async function canonicalizePath(absolutePath: string): Promise<string> {
  const missingSegments: string[] = [];
  let current = resolve(absolutePath);

  for (;;) {
    try {
      const real = await realpath(current);
      return missingSegments.length === 0 ? real : join(real, ...missingSegments.reverse());
    } catch (error) {
      if (!isErrnoException(error) || (error.code !== "ENOENT" && error.code !== "ENOTDIR")) {
        throw pathRejected("The media file path could not be resolved.");
      }
      const parent = dirname(current);
      if (parent === current) {
        throw pathRejected("The media file path could not be resolved.");
      }
      missingSegments.push(basename(current));
      current = parent;
    }
  }
}

/** True when `candidate` equals `root` or lies beneath it. Both must be canonical. */
export function isWithinRoot(root: string, candidate: string): boolean {
  const offset = relative(root, candidate);
  return (
    offset === "" || (offset !== ".." && !offset.startsWith(`..${sep}`) && !isAbsolute(offset))
  );
}

async function findContainingRoot(
  roots: readonly string[],
  candidate: string,
): Promise<string | null> {
  for (const root of roots) {
    const canonicalRoot = await canonicalizePath(root);
    if (isWithinRoot(canonicalRoot, candidate)) {
      return canonicalRoot;
    }
  }
  return null;
}

/**
 * Returns the canonical path of an existing input file inside the policy's input roots.
 * Rejects before any process is spawned.
 */
export async function resolveMediaInputPath(
  policy: MediaPathPolicy,
  pathOrUri: string,
): Promise<string> {
  const candidate = await canonicalizePath(toAbsoluteFilesystemPath(pathOrUri));
  if ((await findContainingRoot(policy.inputRoots, candidate)) === null) {
    throw pathRejected("The media input is outside the directories this operation may read.");
  }

  let isFile = false;
  try {
    isFile = (await stat(candidate)).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) {
    throw new MediaProcessError(
      MEDIA_PROCESS_ERROR_CODES.inputMissing,
      "The media input file does not exist or is not a regular file.",
    );
  }
  return candidate;
}

/**
 * Returns the canonical path of an output file inside the policy's output roots. The
 * output may not exist yet, but it must not be a root directory or an existing directory.
 */
export async function resolveMediaOutputPath(
  policy: MediaPathPolicy,
  pathOrUri: string,
): Promise<string> {
  const candidate = await canonicalizePath(toAbsoluteFilesystemPath(pathOrUri));
  const root = await findContainingRoot(policy.outputRoots, candidate);
  if (root === null) {
    throw pathRejected("The media output is outside the directories this operation may write.");
  }
  if (relative(root, candidate) === "") {
    throw pathRejected("The media output must be a file inside an output directory.");
  }

  try {
    if ((await stat(candidate)).isDirectory()) {
      throw pathRejected("The media output path is an existing directory.");
    }
  } catch (error) {
    if (error instanceof MediaProcessError) {
      throw error;
    }
  }
  return candidate;
}

/** Canonicalizes redaction roots so diagnostics match the paths passed to the tools. */
export async function canonicalRedactionRoots(
  policy: MediaPathPolicy,
): Promise<readonly RedactionRoot[]> {
  const roots: RedactionRoot[] = [];
  for (const root of policy.redactionRoots) {
    const canonical = await canonicalizePath(root.path);
    roots.push({ path: canonical, label: root.label });
    if (canonical !== resolve(root.path)) {
      roots.push({ path: resolve(root.path), label: root.label });
    }
  }
  return roots;
}
