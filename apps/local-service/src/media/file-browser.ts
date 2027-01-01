import { readdir, stat } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join } from "node:path";

import type { FileEntryV1, FileListingResponseV1 } from "@opencut/contracts";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import { canonicalizePath, isWithinRoot } from "../paths.js";
import { defineRoute } from "../router.js";
import type { LocalServiceContext, LocalServiceRoute } from "../server.js";

/*
 * Folder listings for the import file picker. A browser page cannot learn where a file
 * lives on disk, so the editor browses through the service instead. Only folders inside
 * the import media roots are listed, after resolving links, so the picker shows exactly
 * what import would accept and nothing else. Nothing is read except names and sizes.
 */

/** Most entries returned for one folder; the rest are reported as truncated. */
export const MAX_FILE_ENTRIES = 2_000;

/** Extensions shown as media in the picker. Import still checks the file's contents. */
const MEDIA_EXTENSIONS: Readonly<Record<string, FileEntryV1["media"]>> = {
  ".pdf": "slides",
  ".mp4": "video",
  ".m4v": "video",
  ".mov": "video",
  ".webm": "video",
  ".mkv": "video",
  ".wav": "audio",
  ".mp3": "audio",
  ".m4a": "audio",
  ".aac": "audio",
  ".flac": "audio",
  ".ogg": "audio",
  ".oga": "audio",
  ".opus": "audio",
  ".png": "image",
  ".jpg": "image",
  ".jpeg": "image",
  ".webp": "image",
};

export function mediaKindOf(name: string): FileEntryV1["media"] {
  return MEDIA_EXTENSIONS[extname(name).toLowerCase()] ?? null;
}

function outside(): ServiceError {
  return new ServiceError(
    403,
    SERVICE_ERROR_CODES.pathOutsideAllowedRoot,
    "This folder is outside the folders OpenCut may import from.",
  );
}

function unreadable(): ServiceError {
  return new ServiceError(
    404,
    SERVICE_ERROR_CODES.notFound,
    "This folder cannot be opened. It may have been moved or OpenCut may not have access.",
  );
}

export class FileBrowser {
  readonly #roots: readonly string[];

  /** `roots` are the absolute import media roots. */
  public constructor(roots: readonly string[]) {
    this.#roots = roots;
  }

  async #canonicalRoots(): Promise<string[]> {
    const roots: string[] = [];
    for (const root of this.#roots) {
      try {
        roots.push(await canonicalizePath(root));
      } catch {
        // A root that cannot be resolved is left out.
      }
    }
    return roots;
  }

  /** Lists the media roots, or one folder inside them. */
  public async list(path: string | undefined): Promise<FileListingResponseV1> {
    const roots = await this.#canonicalRoots();
    if (path === undefined || path === "") {
      const entries: FileEntryV1[] = [];
      for (const root of roots) {
        const info = await stat(root).catch(() => null);
        if (info === null || !info.isDirectory()) continue;
        entries.push({
          name: basename(root) || root,
          path: root,
          kind: "directory",
          sizeBytes: null,
          modifiedAt: info.mtime.toISOString(),
          media: null,
        });
      }
      return { path: null, parent: null, entries, truncated: false };
    }

    if (path.includes("\0") || !isAbsolute(path)) {
      throw new ServiceError(
        400,
        SERVICE_ERROR_CODES.invalidPathParameter,
        "The folder path must be absolute.",
      );
    }
    let folder: string;
    try {
      folder = await canonicalizePath(path);
    } catch {
      throw unreadable();
    }
    const root = roots.find((candidate) => isWithinRoot(candidate, folder));
    if (root === undefined) throw outside();

    let names: string[];
    try {
      names = await readdir(folder);
    } catch {
      throw unreadable();
    }

    const entries: FileEntryV1[] = [];
    for (const name of names) {
      // Hidden files and folders are left out, as in the system file pickers.
      if (name.startsWith(".")) continue;
      const entryPath = join(folder, name);
      let real: string;
      try {
        real = await canonicalizePath(entryPath);
      } catch {
        continue;
      }
      // A link that leads out of the allowed folders is not shown.
      if (!roots.some((candidate) => isWithinRoot(candidate, real))) continue;
      const info = await stat(real).catch(() => null);
      if (info === null) continue;
      if (info.isDirectory()) {
        entries.push({
          name,
          path: entryPath,
          kind: "directory",
          sizeBytes: null,
          modifiedAt: info.mtime.toISOString(),
          media: null,
        });
      } else if (info.isFile()) {
        entries.push({
          name,
          path: entryPath,
          kind: "file",
          sizeBytes: info.size,
          modifiedAt: info.mtime.toISOString(),
          media: mediaKindOf(name),
        });
      }
    }

    entries.sort((a, b) =>
      a.kind === b.kind
        ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })
        : a.kind === "directory"
          ? -1
          : 1,
    );
    const parent = folder === root ? null : dirname(folder);
    return {
      path: folder,
      parent,
      entries: entries.slice(0, MAX_FILE_ENTRIES),
      truncated: entries.length > MAX_FILE_ENTRIES,
    };
  }
}

/** `GET /api/files[?path=<absolute folder>]` (session token) -> FileListingResponseV1. */
export function fileBrowserRoutes(browser: FileBrowser): LocalServiceRoute[] {
  return [
    defineRoute<LocalServiceContext>({
      method: "GET",
      path: "/api/files",
      handler: async ({ url }) => ({
        status: 200,
        body: await browser.list(url.searchParams.get("path") ?? undefined),
      }),
    }),
  ];
}
