import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { posix, win32 } from "node:path";

import { type EnvironmentSource, readEnvironmentVariable } from "./environment.js";
import { MEDIA_PROCESS_ERROR_CODES, MediaProcessError } from "./errors.js";

export type MediaTool = "ffmpeg" | "ffprobe";

export interface ResolveExecutableOptions {
  /** An explicitly configured absolute executable path. Takes precedence over PATH. */
  readonly explicitPath?: string | undefined;
  /** The environment whose PATH is searched. Defaults to process.env. */
  readonly environment?: EnvironmentSource;
  readonly platform?: NodeJS.Platform;
}

function binaryMissing(tool: MediaTool, configured: boolean): MediaProcessError {
  const message = configured
    ? `The configured ${tool} executable was not found or is not executable. Check the ${tool} path in OpenCut settings.`
    : `${tool} was not found on PATH. Install FFmpeg or configure the ${tool} executable path in OpenCut settings.`;
  return new MediaProcessError(MEDIA_PROCESS_ERROR_CODES.binaryMissing, message);
}

async function isExecutableFile(path: string, platform: NodeJS.Platform): Promise<boolean> {
  try {
    if (!(await stat(path)).isFile()) {
      return false;
    }
    if (platform !== "win32") {
      await access(path, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the absolute path of ffmpeg or ffprobe. An explicit configuration must be an
 * absolute path to an executable file. Otherwise only absolute PATH entries are searched,
 * so a relative entry such as "." cannot substitute a binary from the working directory.
 * On Windows only `.exe` files are accepted, because Node refuses to spawn `.bat` and
 * `.cmd` files without a shell.
 */
export async function resolveMediaExecutable(
  tool: MediaTool,
  options: ResolveExecutableOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const pathApi = platform === "win32" ? win32 : posix;

  if (options.explicitPath !== undefined) {
    const explicit = options.explicitPath;
    if (
      explicit.length === 0 ||
      explicit.includes("\0") ||
      !pathApi.isAbsolute(explicit) ||
      !(await isExecutableFile(pathApi.resolve(explicit), platform))
    ) {
      throw binaryMissing(tool, true);
    }
    return pathApi.resolve(explicit);
  }

  const pathValue = readEnvironmentVariable(options.environment ?? process.env, "PATH", platform);
  const fileName = platform === "win32" ? `${tool}.exe` : tool;
  for (const rawEntry of (pathValue ?? "").split(pathApi.delimiter)) {
    const entry = rawEntry.trim().replace(/^"(.*)"$/, "$1");
    if (entry.length === 0 || entry.includes("\0") || !pathApi.isAbsolute(entry)) {
      continue;
    }
    const candidate = pathApi.join(entry, fileName);
    if (await isExecutableFile(candidate, platform)) {
      return candidate;
    }
  }
  throw binaryMissing(tool, false);
}
