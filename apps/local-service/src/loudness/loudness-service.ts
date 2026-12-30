import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import type { LoudnessV1, MeasureLoudnessRequestV1 } from "@opencut/contracts";
import {
  createProjectMediaPathPolicy,
  isMediaProcessError,
  MEDIA_PROCESS_ERROR_CODES,
  type MediaProcessAdapters,
} from "@opencut/media-process";
import { getProjectDirectoryPaths, type StoragePaths } from "@opencut/project-store/paths";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import { PROJECT_MEDIA_FOLDERS } from "../projects/project-media-folders.js";
import type { ProjectService } from "../projects/project-service.js";

/*
 * Loudness measurement (EBU R128, as YouTube and broadcasters use) of part of a Source
 * Asset, so the editor can level a Clip to a common loudness. The file is only read;
 * nothing is written except FFmpeg's discarded output.
 */

export type LoudnessMedia = Pick<MediaProcessAdapters, "ffmpeg">;

export interface LoudnessServiceOptions {
  readonly storagePaths: StoragePaths;
  readonly projects: ProjectService;
  readonly media: LoudnessMedia;
  readonly mediaRoots: readonly string[];
}

/** Below this, EBU R128 gating leaves nothing to measure: the range is silent. */
const SILENCE_LUFS = -69;

/** Reads the summary FFmpeg's ebur128 filter prints when it finishes. */
export function parseLoudnessSummary(log: string): LoudnessV1 {
  const summary = log.slice(log.lastIndexOf("Summary:"));
  const integrated = /I:\s+(-?[\d.]+|-inf) LUFS/.exec(summary)?.[1];
  const peak = /Peak:\s+(-?[\d.]+|-inf) dBFS/.exec(summary)?.[1];
  const lufs = integrated === undefined || integrated === "-inf" ? null : Number(integrated);
  const silent = lufs === null || lufs <= SILENCE_LUFS;
  return {
    integratedLufs: silent ? null : lufs,
    truePeakDb: silent || peak === undefined || peak === "-inf" ? null : Number(peak),
  };
}

const seconds = (us: number) => (us / 1_000_000).toFixed(6);

export class LoudnessService {
  readonly #options: LoudnessServiceOptions;

  public constructor(options: LoudnessServiceOptions) {
    this.#options = options;
  }

  public async measure(
    projectId: string,
    body: MeasureLoudnessRequestV1,
    signal?: AbortSignal,
  ): Promise<LoudnessV1> {
    const asset = this.#options.projects.loadProject(projectId).assets[body.assetId];
    if (asset === undefined) {
      throw new ServiceError(404, SERVICE_ERROR_CODES.notFound, "That file is not in the project.");
    }
    if (asset.kind === "image" || !asset.probe.streams.some((stream) => stream.kind === "audio")) {
      throw new ServiceError(422, SERVICE_ERROR_CODES.invalidRequest, "That file has no sound.");
    }
    if (asset.availability !== "available") {
      throw new ServiceError(
        409,
        SERVICE_ERROR_CODES.frameUnavailable,
        "The file is missing or unsupported, so its sound cannot be measured. Relink it first.",
      );
    }
    const directories = getProjectDirectoryPaths(this.#options.storagePaths, projectId);
    const policy = createProjectMediaPathPolicy(directories, {
      mediaRoots: [
        ...this.#options.mediaRoots,
        ...PROJECT_MEDIA_FOLDERS.map((folder) => join(directories.projectRoot, folder)),
      ],
    });
    await mkdir(directories.temporaryRoot, { recursive: true });
    try {
      const result = await this.#options.media.ffmpeg({
        policy,
        // The summary is printed at the "info" level; the adapter's default is "error".
        globalOptions: ["-loglevel", "info"],
        inputs: [
          {
            path: asset.sourceUri,
            options: ["-ss", seconds(body.sourceStartUs), "-t", seconds(body.sourceDurationUs)],
          },
        ],
        outputs: [
          {
            path: join(directories.temporaryRoot, `loudness-${randomUUID()}.null`),
            options: ["-vn", "-sn", "-af", "ebur128=peak=true", "-f", "null"],
          },
        ],
        overwrite: true,
        ...(signal === undefined ? {} : { signal }),
      });
      return parseLoudnessSummary(result.stderrTail);
    } catch (error) {
      if (isMediaProcessError(error) && error.code === MEDIA_PROCESS_ERROR_CODES.binaryMissing) {
        throw new ServiceError(503, error.code, error.message);
      }
      if (error instanceof ServiceError) throw error;
      throw new ServiceError(
        422,
        SERVICE_ERROR_CODES.invalidRequest,
        "The sound could not be measured. Try again.",
      );
    }
  }
}
