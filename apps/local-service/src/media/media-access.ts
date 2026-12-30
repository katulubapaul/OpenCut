import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import type { Readable } from "node:stream";

import type { MediaUrlResponseV1, SourceAssetV1 } from "@opencut/contracts";
import type { StoragePaths } from "@opencut/project-store/paths";

import { PROJECT_MEDIA_FOLDERS } from "../projects/project-media-folders.js";
import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import { projectDirectoryPathsFor, resolvePathWithinRoots } from "../paths.js";

/*
 * Media access for Preview. Browser media elements cannot send the session token, so
 * the editor first asks, with the token, for a link to one asset. The link carries a
 * signed capability:
 *
 *   /api/media/<base64url(payload)>.<base64url(HMAC-SHA256(key, payload))>
 *
 * The payload names the project, the asset, which file (proxy or source), and an
 * expiry. The key is random per service launch, so links die when the service stops.
 * A link grants GET and HEAD of that one file and nothing else; the file is located
 * again from the current Project on every request and must still be inside the
 * proxy directory (proxies) or the import media roots (sources).
 */

export const MEDIA_ERROR_CODES = {
  linkInvalid: "MEDIA_LINK_INVALID",
  linkExpired: "MEDIA_LINK_EXPIRED",
  unavailable: "MEDIA_UNAVAILABLE",
  rangeNotSatisfiable: "MEDIA_RANGE_NOT_SATISFIABLE",
} as const;

/** Links last one hour; the editor requests a new one before reuse when it is older. */
export const MEDIA_LINK_TTL_MS = 60 * 60 * 1_000;
const MAX_TOKEN_LENGTH = 2_048;

/** Files made from a Source Asset by media jobs and shown by the editor. */
export type DerivedMediaKind = "thumbnail" | "waveform";
type MediaFileKind = "proxy" | "source" | "render" | DerivedMediaKind;

interface LinkPayload {
  readonly v: 1;
  readonly p: string;
  readonly a: string;
  readonly k: MediaFileKind;
  /** Expiry, milliseconds since the epoch. */
  readonly e: number;
  /** 1: serve as a download. */
  readonly d?: 1;
}

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".flac": "audio/flac",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ppm": "image/x-portable-pixmap",
  ".json": "application/json",
};

export function mediaMimeType(path: string): string {
  return MIME_TYPES[extname(path).toLowerCase()] ?? "application/octet-stream";
}

export interface ByteRange {
  readonly start: number;
  /** Inclusive. */
  readonly end: number;
}

/**
 * Parses a single `bytes=` Range header. Returns null for no (or an ignorable) header,
 * and throws 416 when the range cannot be satisfied. Multiple ranges are not supported
 * and are served as the whole file, which RFC 9110 allows.
 */
export function parseRange(header: string | undefined, sizeBytes: number): ByteRange | null {
  if (header === undefined) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (match === null) return null;
  const [, startText = "", endText = ""] = match;
  const unsatisfiable = () =>
    new ServiceError(
      416,
      MEDIA_ERROR_CODES.rangeNotSatisfiable,
      "The requested byte range is outside the file.",
      {
        headers: { "Content-Range": `bytes */${String(sizeBytes)}` },
      },
    );
  if (startText === "" && endText === "") return null;
  if (startText === "") {
    const suffix = Number(endText);
    if (suffix === 0 || sizeBytes === 0) throw unsatisfiable();
    return { start: Math.max(0, sizeBytes - suffix), end: sizeBytes - 1 };
  }
  const start = Number(startText);
  const end = endText === "" ? sizeBytes - 1 : Math.min(Number(endText), sizeBytes - 1);
  if (!Number.isSafeInteger(start) || start >= sizeBytes || end < start) throw unsatisfiable();
  return { start, end };
}

function base64url(buffer: Buffer): string {
  return buffer.toString("base64url");
}

export interface MediaAccessOptions {
  readonly storagePaths: StoragePaths;
  /** Import roots; source files are served only from inside them. */
  readonly mediaRoots: readonly string[];
  readonly loadAsset: (projectId: string, assetId: string) => SourceAssetV1 | undefined;
  /** File name of a completed export in the project's export folder, if any. */
  readonly loadRenderFile?: (projectId: string, renderId: string) => string | undefined;
  /** file: URI of the asset's latest completed thumbnail or waveform, if any. */
  readonly loadDerived?: (
    projectId: string,
    assetId: string,
    kind: DerivedMediaKind,
  ) => string | undefined;
  readonly now?: () => Date;
  /** Signing key. Defaults to 32 random bytes per instance. */
  readonly key?: Buffer;
  readonly ttlMs?: number;
}

export interface MediaFileResponse {
  readonly status: 200 | 206;
  readonly headers: Record<string, string>;
  readonly stream: Readable | null;
}

export class MediaAccess {
  readonly #options: MediaAccessOptions;
  readonly #key: Buffer;
  readonly #now: () => Date;
  readonly #ttlMs: number;

  public constructor(options: MediaAccessOptions) {
    this.#options = options;
    this.#key = options.key ?? randomBytes(32);
    this.#now = options.now ?? (() => new Date());
    this.#ttlMs = options.ttlMs ?? MEDIA_LINK_TTL_MS;
  }

  /** Issues a link for the asset's proxy when ready, otherwise its source. */
  public issueLink(projectId: string, assetId: string): MediaUrlResponseV1 {
    const asset = this.#requireAsset(projectId, assetId);
    const kind: MediaFileKind = asset.proxy?.status === "ready" ? "proxy" : "source";
    const expiresAtMs = this.#now().getTime() + this.#ttlMs;
    const payload: LinkPayload = { v: 1, p: projectId, a: assetId, k: kind, e: expiresAtMs };
    const encoded = base64url(Buffer.from(JSON.stringify(payload), "utf8"));
    const token = `${encoded}.${base64url(this.#sign(encoded))}`;
    return {
      url: `/api/media/${token}`,
      expiresAt: new Date(expiresAtMs).toISOString(),
      source: kind,
      mimeType: mediaMimeType(kind === "proxy" ? (asset.proxy?.uri ?? "") : asset.sourceUri),
    };
  }

  /**
   * Issues a link to a completed export. With `download`, the browser saves the file
   * under its name instead of playing it.
   */
  public issueRenderLink(
    projectId: string,
    renderId: string,
    download: boolean,
  ): { url: string; expiresAt: string; fileName: string } {
    const fileName = this.#options.loadRenderFile?.(projectId, renderId);
    if (fileName === undefined) throw unavailable();
    const expiresAtMs = this.#now().getTime() + this.#ttlMs;
    const payload: LinkPayload = {
      v: 1,
      p: projectId,
      a: renderId,
      k: "render",
      e: expiresAtMs,
      ...(download ? { d: 1 } : {}),
    };
    const encoded = base64url(Buffer.from(JSON.stringify(payload), "utf8"));
    return {
      url: `/api/media/${encoded}.${base64url(this.#sign(encoded))}`,
      expiresAt: new Date(expiresAtMs).toISOString(),
      fileName,
    };
  }

  /**
   * Issues a link to a file made from the asset: its thumbnail image or its waveform
   * peaks. 404 when the job has not produced one yet.
   */
  public issueDerivedLink(
    projectId: string,
    assetId: string,
    kind: DerivedMediaKind,
  ): { url: string; expiresAt: string } {
    this.#requireAsset(projectId, assetId);
    if (this.#options.loadDerived?.(projectId, assetId, kind) === undefined) throw unavailable();
    const expiresAtMs = this.#now().getTime() + this.#ttlMs;
    const payload: LinkPayload = { v: 1, p: projectId, a: assetId, k: kind, e: expiresAtMs };
    const encoded = base64url(Buffer.from(JSON.stringify(payload), "utf8"));
    return {
      url: `/api/media/${encoded}.${base64url(this.#sign(encoded))}`,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  /** Serves the file a link names, honoring a byte range. */
  public async open(
    token: string,
    rangeHeader: string | undefined,
    headOnly: boolean,
  ): Promise<MediaFileResponse> {
    const payload = this.#verify(token);
    const path =
      payload.k === "render"
        ? await this.#resolveRender(payload)
        : payload.k === "thumbnail" || payload.k === "waveform"
          ? await this.#resolveDerived(payload, payload.k)
          : await this.#resolveFile(payload, this.#requireAsset(payload.p, payload.a));
    let size: number;
    try {
      const info = await stat(path);
      if (!info.isFile()) throw new Error("Not a file");
      size = info.size;
    } catch {
      throw unavailable();
    }
    const range = parseRange(rangeHeader, size);
    const start = range?.start ?? 0;
    const end = range?.end ?? size - 1;
    const headers: Record<string, string> = {
      "Content-Type": mediaMimeType(path),
      "Content-Length": String(size === 0 ? 0 : end - start + 1),
      "Accept-Ranges": "bytes",
      "Content-Disposition":
        payload.d === 1
          ? `attachment; filename="${basename(path).replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(basename(path))}`
          : "inline",
      "Cross-Origin-Resource-Policy": "same-origin",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "private, no-store",
    };
    if (range !== null)
      headers["Content-Range"] = `bytes ${String(start)}-${String(end)}/${String(size)}`;
    const stream = headOnly || size === 0 ? null : createReadStream(path, { start, end });
    return { status: range === null ? 200 : 206, headers, stream };
  }

  #sign(encoded: string): Buffer {
    return createHmac("sha256", this.#key).update(encoded, "utf8").digest();
  }

  #verify(token: string): LinkPayload {
    const invalid = () =>
      new ServiceError(
        403,
        MEDIA_ERROR_CODES.linkInvalid,
        "The media link is not valid. Reload the preview.",
      );
    if (token.length > MAX_TOKEN_LENGTH) throw invalid();
    const parts = token.split(".");
    const [encoded, signature] = parts;
    if (parts.length !== 2 || encoded === undefined || signature === undefined) throw invalid();
    const expected = this.#sign(encoded);
    const actual = Buffer.from(signature, "base64url");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw invalid();
    let payload: unknown;
    try {
      payload = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    } catch {
      throw invalid();
    }
    if (
      typeof payload !== "object" ||
      payload === null ||
      (payload as LinkPayload).v !== 1 ||
      typeof (payload as LinkPayload).p !== "string" ||
      typeof (payload as LinkPayload).a !== "string" ||
      ((payload as LinkPayload).k !== "proxy" &&
        (payload as LinkPayload).k !== "source" &&
        (payload as LinkPayload).k !== "render" &&
        (payload as LinkPayload).k !== "thumbnail" &&
        (payload as LinkPayload).k !== "waveform") ||
      typeof (payload as LinkPayload).e !== "number"
    ) {
      throw invalid();
    }
    const checked = payload as LinkPayload;
    if (checked.e <= this.#now().getTime()) {
      throw new ServiceError(
        403,
        MEDIA_ERROR_CODES.linkExpired,
        "The media link has expired. Reload the preview.",
      );
    }
    return checked;
  }

  #requireAsset(projectId: string, assetId: string): SourceAssetV1 {
    const asset = this.#options.loadAsset(projectId, assetId);
    if (asset === undefined) {
      throw new ServiceError(404, SERVICE_ERROR_CODES.notFound, "The Source Asset does not exist.");
    }
    return asset;
  }

  async #resolveRender(payload: LinkPayload): Promise<string> {
    const fileName = this.#options.loadRenderFile?.(payload.p, payload.a);
    if (fileName === undefined) throw unavailable();
    const { renderOutputRoot } = projectDirectoryPathsFor(this.#options.storagePaths, payload.p);
    return withinRoots([renderOutputRoot], join(renderOutputRoot, fileName));
  }

  async #resolveDerived(payload: LinkPayload, kind: DerivedMediaKind): Promise<string> {
    this.#requireAsset(payload.p, payload.a);
    const uri = this.#options.loadDerived?.(payload.p, payload.a, kind);
    if (uri === undefined) throw unavailable();
    // Thumbnails and waveforms are written only inside the project's proxy folder.
    const { proxyRoot } = projectDirectoryPathsFor(this.#options.storagePaths, payload.p);
    return withinRoots([proxyRoot], uri);
  }

  async #resolveFile(payload: LinkPayload, asset: SourceAssetV1): Promise<string> {
    if (payload.k === "proxy") {
      if (asset.proxy?.status !== "ready") throw unavailable();
      const { proxyRoot } = projectDirectoryPathsFor(this.#options.storagePaths, payload.p);
      return withinRoots([proxyRoot], asset.proxy.uri);
    }
    if (asset.availability !== "available") throw unavailable();
    // Source Assets live in the import folders, or in the project's own folders for media
    // OpenCut made (voice-over recordings and freeze frames).
    const { projectRoot } = projectDirectoryPathsFor(this.#options.storagePaths, payload.p);
    const roots = [
      ...this.#options.mediaRoots,
      ...PROJECT_MEDIA_FOLDERS.map((folder) => join(projectRoot, folder)),
    ];
    return withinRoots(roots, asset.sourceUri);
  }
}

function unavailable(): ServiceError {
  return new ServiceError(
    404,
    MEDIA_ERROR_CODES.unavailable,
    "The media file is missing or cannot be served.",
  );
}

async function withinRoots(roots: readonly string[], uri: string): Promise<string> {
  try {
    return await resolvePathWithinRoots(roots, uri);
  } catch {
    // Do not reveal whether the file exists outside the allowed roots.
    throw unavailable();
  }
}
