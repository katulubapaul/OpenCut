import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  CONTRACT_SCHEMA_VERSION,
  type CaptureFrameRequestV1,
  type ImportAssetsResponseV1,
} from "@opencut/contracts";
import {
  createProjectMediaPathPolicy,
  isMediaProcessError,
  MEDIA_PROCESS_ERROR_CODES,
  type MediaProcessAdapters,
} from "@opencut/media-process";
import { getProjectDirectoryPaths, type StoragePaths } from "@opencut/project-store/paths";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import { FRAMES_FOLDER } from "../projects/project-media-folders.js";
import type { MutationResult, ProjectService } from "../projects/project-service.js";

/*
 * Freeze frames: one frame of a video, saved as a PNG picture in the Project's `frames`
 * folder and imported, so the editor can hold it on the Timeline. The video file is only
 * read. The picture is OpenCut's own file: it is deleted with the Project when the
 * Project is deleted permanently.
 */

export { FRAMES_FOLDER } from "../projects/project-media-folders.js";

export type FrameMedia = Pick<MediaProcessAdapters, "ffmpeg">;

export interface FrameServiceOptions {
  readonly storagePaths: StoragePaths;
  readonly projects: ProjectService;
  readonly media: FrameMedia;
  /** Folders Source Assets may be read from (the import folders). */
  readonly mediaRoots: readonly string[];
  readonly createId?: () => string;
}

function seconds(us: number): string {
  return (us / 1_000_000).toFixed(6);
}

export class FrameService {
  readonly #storagePaths: StoragePaths;
  readonly #projects: ProjectService;
  readonly #media: FrameMedia;
  readonly #mediaRoots: readonly string[];
  readonly #createId: () => string;

  public constructor(options: FrameServiceOptions) {
    this.#storagePaths = options.storagePaths;
    this.#projects = options.projects;
    this.#media = options.media;
    this.#mediaRoots = options.mediaRoots;
    this.#createId = options.createId ?? randomUUID;
  }

  public async capture(
    projectId: string,
    body: CaptureFrameRequestV1,
    signal?: AbortSignal,
  ): Promise<MutationResult<ImportAssetsResponseV1>> {
    const snapshot = this.#projects.loadProject(projectId);
    const asset = snapshot.assets[body.assetId];
    if (asset === undefined) {
      throw new ServiceError(
        404,
        SERVICE_ERROR_CODES.notFound,
        "That video is not in the project.",
      );
    }
    if (asset.kind !== "video") {
      throw new ServiceError(
        422,
        SERVICE_ERROR_CODES.invalidRequest,
        "Only a video has frames to hold.",
      );
    }
    if (asset.availability !== "available") {
      throw new ServiceError(
        409,
        SERVICE_ERROR_CODES.frameUnavailable,
        "The video file is missing or unsupported, so its frame cannot be saved. Relink it first.",
      );
    }
    // The last frame starts a little before the end; ask for a time FFmpeg can decode.
    const atUs = Math.min(body.sourceTimeUs, Math.max(0, asset.probe.durationUs - 50_000));

    const directories = getProjectDirectoryPaths(this.#storagePaths, projectId);
    const policy = createProjectMediaPathPolicy(directories, { mediaRoots: this.#mediaRoots });
    const id = this.#createId();
    const working = join(directories.temporaryRoot, `frame-${id}.png`);
    const folder = join(directories.projectRoot, FRAMES_FOLDER);
    const final = join(
      folder,
      `Frame ${seconds(atUs).replace(/0+$/, "").replace(/\.$/, "")}s ${id.slice(0, 4)}.png`,
    );

    await mkdir(directories.temporaryRoot, { recursive: true });
    try {
      await this.#media.ffmpeg({
        policy,
        // Seeking before the input is fast and frame-accurate for decoded output.
        inputs: [{ path: asset.sourceUri, options: ["-ss", seconds(atUs)] }],
        outputs: [
          { path: working, options: ["-frames:v", "1", "-an", "-f", "image2", "-c:v", "png"] },
        ],
        ...(signal === undefined ? {} : { signal }),
      });
      await mkdir(folder, { recursive: true });
      await rename(working, final);
    } catch (error) {
      await rm(working, { force: true });
      if (isMediaProcessError(error) && error.code === MEDIA_PROCESS_ERROR_CODES.binaryMissing) {
        throw new ServiceError(503, error.code, error.message);
      }
      if (error instanceof ServiceError) throw error;
      throw new ServiceError(
        422,
        SERVICE_ERROR_CODES.frameUnavailable,
        "That frame could not be saved from the video. Try a slightly different time.",
      );
    }

    try {
      const result = await this.#projects.importAssets(
        projectId,
        {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          sourceUris: [pathToFileURL(final).href],
          idempotencyKey: `frame-${id}`,
        },
        signal,
      );
      if (result.body.accepted.length === 0) {
        await rm(final, { force: true });
        throw new ServiceError(
          422,
          SERVICE_ERROR_CODES.frameUnavailable,
          result.body.rejected[0]?.message ?? "The saved frame could not be imported.",
        );
      }
      return result;
    } catch (error) {
      await rm(final, { force: true });
      throw error;
    }
  }
}
