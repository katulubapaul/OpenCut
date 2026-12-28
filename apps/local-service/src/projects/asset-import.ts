import type { RejectedAssetResultV1 } from "@opencut/contracts";
import {
  createMediaProcessAdapters,
  inspectSourceMedia,
  isMediaProcessError,
  MEDIA_PROCESS_ERROR_CODES,
  sourceDisplayName,
  type InspectedSourceMedia,
  type MediaPathPolicy,
  type MediaProcessAdapters,
} from "@opencut/media-process";

import { ServiceError } from "../errors.js";

/** The media tools the import needs. `createMediaProcessAdapters()` satisfies it. */
export type AssetImportMedia = Pick<MediaProcessAdapters, "probe" | "resolveExecutable">;

export interface AssetImportOptions {
  /** FFprobe adapter. Defaults to adapters that search PATH for ffprobe. */
  readonly media?: AssetImportMedia;
  /**
   * Absolute directories the Creator may import from, in addition to the project
   * directory. Files outside every root are rejected with MEDIA_PATH_REJECTED.
   */
  readonly mediaRoots?: readonly string[];
}

export type InspectionOutcome =
  | { readonly index: number; readonly ok: true; readonly source: InspectedSourceMedia }
  | { readonly index: number; readonly ok: false; readonly rejection: RejectedAssetResultV1 };

/** Codes that describe the machine or the request, not one file, and so stop the import. */
const REQUEST_LEVEL_CODES: ReadonlySet<string> = new Set([
  MEDIA_PROCESS_ERROR_CODES.binaryMissing,
  MEDIA_PROCESS_ERROR_CODES.cancelled,
]);

export function defaultAssetImportMedia(): AssetImportMedia {
  return createMediaProcessAdapters();
}

function requestLevelError(code: string, message: string): ServiceError {
  return new ServiceError(503, code, message);
}

/**
 * Checks that FFprobe is available, then inspects each requested file in order. Files
 * are only read. A rejected file becomes a per-item rejection with a stable code and a
 * redacted, plain-language reason, so one bad file never blocks the others. A missing
 * FFprobe binary or a cancelled request fails the whole import before anything changes.
 */
export async function inspectImportSources(
  media: AssetImportMedia,
  policy: MediaPathPolicy,
  sourceUris: readonly string[],
  signal?: AbortSignal,
): Promise<InspectionOutcome[]> {
  try {
    await media.resolveExecutable("ffprobe");
  } catch (error) {
    if (isMediaProcessError(error)) {
      throw requestLevelError(error.code, error.message);
    }
    throw error;
  }

  const outcomes: InspectionOutcome[] = [];
  for (const [index, pathOrUri] of sourceUris.entries()) {
    if (signal?.aborted === true) {
      throw requestLevelError(MEDIA_PROCESS_ERROR_CODES.cancelled, "The import was cancelled.");
    }
    try {
      const source = await inspectSourceMedia({ media, policy, pathOrUri, signal });
      outcomes.push({ index, ok: true, source });
    } catch (error) {
      if (!isMediaProcessError(error)) {
        throw error;
      }
      if (REQUEST_LEVEL_CODES.has(error.code)) {
        throw requestLevelError(error.code, error.message);
      }
      const structured = error.toStructuredError();
      outcomes.push({
        index,
        ok: false,
        rejection: {
          index,
          displayName: sourceDisplayName(pathOrUri),
          code: structured.code,
          message: structured.message,
          details: structured.details,
        },
      });
    }
  }
  return outcomes;
}
