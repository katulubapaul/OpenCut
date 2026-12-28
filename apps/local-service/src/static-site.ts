import { createReadStream } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { extname, join, sep } from "node:path";
import type { Readable } from "node:stream";

import { SERVICE_ERROR_CODES, ServiceError } from "./errors.js";

/*
 * Serves the built editor (index.html and its hashed assets) from the local service, so
 * the link the service prints opens the editor directly. Only GET and HEAD reach this,
 * only for paths outside /api, and only files inside the editor folder are served.
 */

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
};

/**
 * Content Security Policy for the editor page: everything comes from this service.
 * Media and pictures may also come from blob: and data: URLs the editor creates.
 */
export const EDITOR_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "font-src 'self'",
  "connect-src 'self'",
  "worker-src 'self' blob:",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

export interface StaticFile {
  readonly status: 200;
  readonly headers: Record<string, string>;
  readonly stream: Readable | null;
}

function notFound(): ServiceError {
  return new ServiceError(
    404,
    SERVICE_ERROR_CODES.notFound,
    "The requested resource does not exist.",
  );
}

/** True for paths the editor owns: everything except the API. */
export function isEditorPath(pathname: string): boolean {
  return pathname !== "/api" && !pathname.startsWith("/api/");
}

export class StaticSite {
  readonly #root: string;
  #realRoot: Promise<string> | null = null;

  /** `root` is the folder made by the editor's production build (with index.html). */
  public constructor(root: string) {
    this.#root = root;
  }

  async #resolveRoot(): Promise<string> {
    this.#realRoot ??= realpath(this.#root);
    return this.#realRoot;
  }

  /** The file for a path, inside the root and following no link out of it; or null. */
  async #find(pathname: string): Promise<{ path: string; size: number } | null> {
    const root = await this.#resolveRoot();
    let segments: string[];
    try {
      segments = pathname
        .split("/")
        .filter((segment) => segment.length > 0)
        .map((segment) => decodeURIComponent(segment));
    } catch {
      return null;
    }
    // The server already refuses dot segments; refuse separators hidden in a segment too.
    if (segments.some((segment) => segment === "." || segment === ".." || /[\\/\0]/.test(segment)))
      return null;
    const candidate = segments.length === 0 ? join(root, "index.html") : join(root, ...segments);
    try {
      const real = await realpath(candidate);
      if (real !== root && !real.startsWith(root + sep)) return null;
      const info = await stat(real);
      return info.isFile() ? { path: real, size: info.size } : null;
    } catch {
      return null;
    }
  }

  /**
   * Opens the file for a request path. A path with no file extension that matches no
   * file is a page of the editor, so it gets index.html; a missing asset is a 404.
   */
  public async open(pathname: string, headOnly: boolean): Promise<StaticFile> {
    let file = await this.#find(pathname);
    const lastSegment = pathname.split("/").at(-1) ?? "";
    if (file === null && extname(lastSegment) === "") file = await this.#find("/index.html");
    if (file === null) throw notFound();

    const extension = extname(file.path).toLowerCase();
    const isPage = extension === ".html";
    // Built assets have content hashes in their names, so they never change.
    const hashed = /\/assets\//.test(pathname) && !isPage;
    const headers: Record<string, string> = {
      "Content-Type": CONTENT_TYPES[extension] ?? "application/octet-stream",
      "Content-Length": String(file.size),
      "Cache-Control": hashed ? "public, max-age=31536000, immutable" : "no-store",
      "Referrer-Policy": "no-referrer",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Cross-Origin-Opener-Policy": "same-origin",
    };
    if (isPage) {
      headers["Content-Security-Policy"] = EDITOR_CONTENT_SECURITY_POLICY;
      headers["X-Frame-Options"] = "DENY";
    }
    return {
      status: 200,
      headers,
      stream: headOnly || file.size === 0 ? null : createReadStream(file.path),
    };
  }
}
