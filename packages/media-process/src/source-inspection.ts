import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { basename } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

import type { MediaProcessAdapters } from "./adapters.js";
import { MEDIA_PROCESS_ERROR_CODES, MediaProcessError } from "./errors.js";
import type { MediaProbe } from "./ffprobe-parser.js";
import { resolveMediaInputPath, toAbsoluteFilesystemPath, type MediaPathPolicy } from "./paths.js";
import { classifySupportedMedia, type SupportedMediaKind } from "./supported-media.js";

/** Prefix of Source Asset fingerprints: the lowercase hex SHA-256 of the file bytes. */
export const SOURCE_FINGERPRINT_PREFIX = "sha256:";

const MAX_DISPLAY_NAME_LENGTH = 255;

/**
 * The file name shown to the Creator for a requested source. Never a path: directories
 * are dropped, control characters removed, and the result is length-limited. Works for
 * malformed input, so rejected items can still be identified.
 */
export function sourceDisplayName(pathOrUri: string): string {
  let name: string;
  try {
    name = basename(toAbsoluteFilesystemPath(pathOrUri));
  } catch {
    const lastSegment = String(pathOrUri).split(/[\\/]/).pop() ?? "";
    try {
      name = decodeURIComponent(lastSegment);
    } catch {
      name = lastSegment;
    }
  }
  // eslint-disable-next-line no-control-regex
  const printable = name.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  const limited =
    printable.length > MAX_DISPLAY_NAME_LENGTH
      ? `${printable.slice(0, MAX_DISPLAY_NAME_LENGTH)}...`
      : printable;
  return limited.length > 0 ? limited : "(unnamed file)";
}

/**
 * Streams a file through SHA-256. The file is opened read-only and never copied, so its
 * bytes and modification time are unchanged.
 */
export async function fingerprintFile(
  canonicalPath: string,
  signal?: AbortSignal,
): Promise<string> {
  const hash = createHash("sha256");
  try {
    await pipeline(
      createReadStream(canonicalPath, { flags: "r" }),
      hash,
      signal === undefined ? {} : { signal },
    );
  } catch (error) {
    if (signal?.aborted === true) {
      throw new MediaProcessError(
        MEDIA_PROCESS_ERROR_CODES.cancelled,
        "Reading the media file was cancelled.",
      );
    }
    const code = error instanceof Error && "code" in error ? String(error.code) : "";
    throw new MediaProcessError(
      code === "ENOENT"
        ? MEDIA_PROCESS_ERROR_CODES.inputMissing
        : MEDIA_PROCESS_ERROR_CODES.readFailed,
      code === "ENOENT"
        ? "The media input file does not exist or is not a regular file."
        : "The media file could not be read. Check that it is not locked by another program and that OpenCut may read it.",
    );
  }
  return `${SOURCE_FINGERPRINT_PREFIX}${hash.digest("hex")}`;
}

/** Everything needed to register a file as an immutable Source Asset. */
export interface InspectedSourceMedia {
  /** Canonical absolute path. Internal; never show it in diagnostics. */
  readonly canonicalPath: string;
  /** `file:` URI of the canonical path, stored as SourceAsset.sourceUri. */
  readonly sourceUri: string;
  readonly displayName: string;
  readonly fingerprint: string;
  readonly kind: SupportedMediaKind;
  readonly probe: MediaProbe;
}

export interface InspectSourceMediaRequest {
  readonly media: Pick<MediaProcessAdapters, "probe">;
  readonly policy: MediaPathPolicy;
  readonly pathOrUri: string;
  readonly signal?: AbortSignal | undefined;
}

async function fileVersion(canonicalPath: string): Promise<string> {
  try {
    const stats = await stat(canonicalPath, { bigint: true });
    return `${String(stats.size)}:${String(stats.mtimeNs)}`;
  } catch {
    throw new MediaProcessError(
      MEDIA_PROCESS_ERROR_CODES.inputMissing,
      "The media input file does not exist or is not a regular file.",
    );
  }
}

/**
 * Resolves a requested source through the path policy, fingerprints it, probes it with
 * FFprobe, and validates it against the Supported Media list. Nothing is written: the
 * source is only read. Throws a redacted MediaProcessError when the file is rejected.
 */
export async function inspectSourceMedia(
  request: InspectSourceMediaRequest,
): Promise<InspectedSourceMedia> {
  const canonicalPath = await resolveMediaInputPath(request.policy, request.pathOrUri);
  const before = await fileVersion(canonicalPath);
  const fingerprint = await fingerprintFile(canonicalPath, request.signal);
  const probed = await request.media.probe({
    policy: request.policy,
    inputPath: canonicalPath,
    signal: request.signal,
  });
  if ((await fileVersion(canonicalPath)) !== before) {
    throw new MediaProcessError(
      MEDIA_PROCESS_ERROR_CODES.sourceChanged,
      "The file changed while OpenCut was reading it. Wait until it has finished copying or recording, then import it again.",
    );
  }

  const { kind, probe } = classifySupportedMedia(probed);
  return {
    canonicalPath,
    sourceUri: pathToFileURL(canonicalPath).href,
    displayName: sourceDisplayName(request.pathOrUri),
    fingerprint,
    kind,
    probe,
  };
}
