import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  CONTRACT_SCHEMA_VERSION,
  type CleanAudioRequestV1,
  type ImportAssetsResponseV1,
} from "@opencut/contracts";
import {
  createProjectMediaPathPolicy,
  isMediaProcessError,
  MEDIA_PROCESS_ERROR_CODES,
  type MediaProcessAdapters,
} from "@opencut/media-process";
import { getProjectDirectoryPaths, type StoragePaths } from "@opencut/project-store/paths";
import { escapeFilterValue } from "@opencut/render-graph";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import { CLEANED_FOLDER, PROJECT_MEDIA_FOLDERS } from "../projects/project-media-folders.js";
import type { MutationResult, ProjectService } from "../projects/project-service.js";

/*
 * Cleaner sound for voices recorded on laptop and classroom microphones. FFmpeg makes a
 * copy of the file in the Project's `cleaned` folder with its sound filtered, and the copy
 * is imported; the editor then plays the copy in place of the original (undoable). The
 * original file is only read. A video keeps its picture as it is (copied, not
 * re-encoded), so the copy has exactly the same frames and timing.
 *
 * The filters, in order (noise first, as the model was trained on unfiltered sound):
 * - hum: notch filters at the mains frequency and its next three harmonics;
 * - voice clarity: a high-pass at 80 Hz (rumble, handling noise), less boxiness around
 *   300 Hz, and a lift around 3 kHz, where consonants are;
 * - noise reduction: FFmpeg's RNNoise filter (arnndn) with the "conjoined-burgers" model,
 *   trained to keep voices (and other wanted sound) and remove the noise of an ordinary
 *   room: fans, air conditioning, computers, hiss. "Reduce a little" mixes some of the
 *   original back in and "Reduce a lot" runs the filter twice. On the README's noisy lecture it lowers
 *   the noise in pauses by about 4, 6.5 and 9 dB, and the voice by less than 0.5 dB.
 *   (The "somnolent-hogwash" model used before removed more noise, but with some noise
 *   it removed the voice as well, by up to 40 dB. See audio-cleanup.test.ts.);
 * - a limiter, so the lift never clips.
 * The sound is written losslessly (FLAC), so cleaning never adds compression artefacts.
 */

export type AudioCleanupMedia = Pick<MediaProcessAdapters, "ffmpeg">;

export interface AudioCleanupServiceOptions {
  readonly storagePaths: StoragePaths;
  readonly projects: ProjectService;
  readonly media: AudioCleanupMedia;
  /** Folders Source Assets may be read from (the import folders). */
  readonly mediaRoots: readonly string[];
  readonly createId?: () => string;
}

/** How much of the denoised sound is used (the rest is the original), and how many passes. */
const NOISE_REDUCTION = {
  light: { mix: 0.6, passes: 1 },
  medium: { mix: 1, passes: 1 },
  strong: { mix: 1, passes: 2 },
} as const;

/** The bundled RNNoise model (see assets/rnnoise/README.md). */
export const RNNOISE_MODEL = fileURLToPath(
  new URL("../../assets/rnnoise/conjoined-burgers.rnnn", import.meta.url),
);

/** The FFmpeg audio filters for the chosen clean-up. */
export function cleanupFilters(
  request: Omit<CleanAudioRequestV1, "schemaVersion" | "assetId">,
  model: string = RNNOISE_MODEL,
): string {
  const filters: string[] = [];
  // Noise first: the model was trained on unfiltered recordings.
  if (request.noiseReduction !== "off") {
    const { mix, passes } = NOISE_REDUCTION[request.noiseReduction];
    for (let pass = 0; pass < passes; pass += 1) {
      filters.push(`arnndn=m=${escapeFilterValue(model)}:mix=${String(mix)}`);
    }
  }
  if (request.hum !== "off") {
    const base = Number(request.hum);
    for (const harmonic of [1, 2, 3, 4]) {
      filters.push(`bandreject=f=${String(base * harmonic)}:width_type=q:w=30`);
    }
  }
  if (request.voiceClarity) {
    filters.push(
      "highpass=f=80:poles=2",
      "equalizer=f=300:width_type=o:w=1.2:g=-2.5",
      "equalizer=f=3200:width_type=o:w=1.5:g=3",
    );
  }
  filters.push("alimiter=limit=0.97:level=false");
  return filters.join(",");
}

/** A short description for the file name, such as "noise, hum 50 Hz, voice". */
function describe(request: CleanAudioRequestV1): string {
  return [
    request.noiseReduction === "off" ? "" : `noise ${request.noiseReduction}`,
    request.hum === "off" ? "" : `hum ${request.hum} Hz`,
    request.voiceClarity ? "voice" : "",
  ]
    .filter((part) => part !== "")
    .join(", ");
}

export class AudioCleanupService {
  readonly #storagePaths: StoragePaths;
  readonly #projects: ProjectService;
  readonly #media: AudioCleanupMedia;
  readonly #mediaRoots: readonly string[];
  readonly #createId: () => string;

  public constructor(options: AudioCleanupServiceOptions) {
    this.#storagePaths = options.storagePaths;
    this.#projects = options.projects;
    this.#media = options.media;
    this.#mediaRoots = options.mediaRoots;
    this.#createId = options.createId ?? randomUUID;
  }

  public async clean(
    projectId: string,
    body: CleanAudioRequestV1,
    signal?: AbortSignal,
  ): Promise<MutationResult<ImportAssetsResponseV1>> {
    const snapshot = this.#projects.loadProject(projectId);
    const asset = snapshot.assets[body.assetId];
    if (asset === undefined) {
      throw new ServiceError(404, SERVICE_ERROR_CODES.notFound, "That file is not in the project.");
    }
    if (!asset.probe.streams.some((stream) => stream.kind === "audio")) {
      throw new ServiceError(
        422,
        SERVICE_ERROR_CODES.invalidRequest,
        "This file has no sound to clean up.",
      );
    }
    if (asset.availability !== "available") {
      throw new ServiceError(
        409,
        SERVICE_ERROR_CODES.cleanupUnavailable,
        "The file is missing or unsupported, so its sound cannot be cleaned up. Relink it first.",
      );
    }

    const directories = getProjectDirectoryPaths(this.#storagePaths, projectId);
    const policy = createProjectMediaPathPolicy(directories, {
      // Recordings and earlier clean-ups can be cleaned again.
      mediaRoots: [
        ...this.#mediaRoots,
        ...PROJECT_MEDIA_FOLDERS.map((folder) => join(directories.projectRoot, folder)),
      ],
    });
    const video = asset.kind === "video";
    const extension = video ? ".mkv" : ".flac";
    const id = this.#createId();
    const working = join(directories.temporaryRoot, `cleaned-${id}${extension}`);
    const folder = join(directories.projectRoot, CLEANED_FOLDER);
    const source = basename(fileURLToPath(asset.sourceUri), extname(asset.sourceUri));
    const name = `${source.replace(/ \(cleaned[^)]*\)( \w{4})?$/, "").slice(0, 80)} (cleaned, ${describe(body)}) ${id.slice(0, 4)}${extension}`;
    const final = join(folder, name);

    await mkdir(directories.temporaryRoot, { recursive: true });
    try {
      await this.#media.ffmpeg({
        policy,
        inputs: [{ path: fileURLToPath(asset.sourceUri) }],
        outputs: [
          {
            path: working,
            options: [
              ...(video ? ["-map", "0:v:0", "-c:v", "copy"] : ["-vn"]),
              ...["-map", "0:a:0", "-af", cleanupFilters(body), "-c:a", "flac"],
              // Keeps the original's rate and channels, and its timing exactly.
              ...["-map_metadata", "0", "-f", video ? "matroska" : "flac"],
            ],
          },
        ],
        // An hour-long lecture takes a few minutes.
        limits: { timeoutMs: 2 * 60 * 60 * 1000 },
        ...(signal === undefined ? {} : { signal }),
      });
      await mkdir(folder, { recursive: true });
      await rename(working, final);
    } catch (error) {
      await rm(working, { force: true });
      if (isMediaProcessError(error) && error.code === MEDIA_PROCESS_ERROR_CODES.binaryMissing) {
        throw new ServiceError(503, error.code, error.message);
      }
      if (isMediaProcessError(error) && error.code === MEDIA_PROCESS_ERROR_CODES.cancelled) {
        throw error;
      }
      if (error instanceof ServiceError) throw error;
      throw new ServiceError(
        422,
        SERVICE_ERROR_CODES.cleanupUnavailable,
        "The sound of this file could not be cleaned up. The file may be damaged; try it in another player.",
      );
    }

    try {
      const result = await this.#projects.importAssets(
        projectId,
        {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          sourceUris: [pathToFileURL(final).href],
          idempotencyKey: `cleaned-${id}`,
        },
        signal,
      );
      if (result.body.accepted.length === 0) {
        await rm(final, { force: true });
        throw new ServiceError(
          422,
          SERVICE_ERROR_CODES.cleanupUnavailable,
          result.body.rejected[0]?.message ?? "The cleaned copy could not be imported.",
        );
      }
      return result;
    } catch (error) {
      await rm(final, { force: true });
      throw error;
    }
  }
}
