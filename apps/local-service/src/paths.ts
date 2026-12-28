import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import {
  getProjectDirectoryPaths,
  type ProjectDirectoryPaths,
  type StoragePaths,
} from "@opencut/project-store/paths";

import { SERVICE_ERROR_CODES, ServiceError } from "./errors.js";

const URI_SCHEME_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]+):/;

function invalidPath(message: string): ServiceError {
  return new ServiceError(400, SERVICE_ERROR_CODES.invalidPath, message);
}

/**
 * Converts a client-supplied path or file: URI into an absolute filesystem path.
 * Other URI schemes are rejected. Single-letter "schemes" are Windows drive letters.
 */
export function toFilesystemPath(pathOrUri: string): string {
  if (typeof pathOrUri !== "string" || pathOrUri.length === 0) {
    throw invalidPath("A filesystem path is required.");
  }

  if (pathOrUri.includes("\0")) {
    throw invalidPath("Filesystem paths must not contain null characters.");
  }

  const scheme = URI_SCHEME_PATTERN.exec(pathOrUri)?.[1];

  if (scheme === undefined) {
    return pathOrUri;
  }

  if (scheme.toLowerCase() !== "file") {
    throw invalidPath("Only local file paths and file: URIs are supported.");
  }

  try {
    return fileURLToPath(pathOrUri);
  } catch {
    throw invalidPath("The file: URI is not a valid local path.");
  }
}

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

/**
 * Resolves symbolic links for the deepest existing ancestor of an absolute path and
 * re-appends the segments that do not exist yet. This catches symlink and junction
 * escapes for both existing inputs and not-yet-created outputs.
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
        throw invalidPath("The filesystem path could not be resolved.");
      }

      const parent = dirname(current);
      if (parent === current) {
        throw invalidPath("The filesystem path could not be resolved.");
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

/**
 * Resolves `pathOrUri` (relative paths resolve against `root`), canonicalizes it, and
 * returns the canonical path only when it stays inside the canonical `root`.
 */
export async function resolvePathWithinRoot(root: string, pathOrUri: string): Promise<string> {
  return resolvePathWithinRoots([root], pathOrUri);
}

/**
 * Like resolvePathWithinRoot, but accepts any of several roots. Relative paths resolve
 * against the first root.
 */
export async function resolvePathWithinRoots(
  roots: readonly string[],
  pathOrUri: string,
): Promise<string> {
  const [primaryRoot] = roots;
  if (primaryRoot === undefined) {
    throw new TypeError("At least one allowed root is required.");
  }

  const filesystemPath = toFilesystemPath(pathOrUri);
  const candidate = await canonicalizePath(resolve(primaryRoot, filesystemPath));

  for (const root of roots) {
    if (isWithinRoot(await canonicalizePath(root), candidate)) {
      return candidate;
    }
  }

  throw new ServiceError(
    403,
    SERVICE_ERROR_CODES.pathOutsideAllowedRoot,
    "The path is outside the directories this operation may access.",
  );
}

/**
 * Returns the project directory layout from project-store, translating invalid project
 * identifiers into a structured client error.
 */
export function projectDirectoryPathsFor(
  storagePaths: StoragePaths,
  projectId: string,
): ProjectDirectoryPaths {
  try {
    return getProjectDirectoryPaths(storagePaths, projectId);
  } catch {
    throw new ServiceError(
      400,
      SERVICE_ERROR_CODES.invalidProjectId,
      "The project identifier may contain only letters, numbers, underscores, or hyphens.",
    );
  }
}
