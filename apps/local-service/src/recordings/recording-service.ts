import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

import { CONTRACT_SCHEMA_VERSION, type ImportAssetsResponseV1 } from "@opencut/contracts";
import {
  createProjectMediaPathPolicy,
  isMediaProcessError,
  MEDIA_PROCESS_ERROR_CODES,
  type MediaProcessAdapters,
} from "@opencut/media-process";
import { getProjectDirectoryPaths, type StoragePaths } from "@opencut/project-store/paths";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import { RECORDINGS_FOLDER } from "../projects/project-media-folders.js";
import type { ProjectService } from "../projects/project-service.js";

/*
 * Voice-over recordings made in the editor. The browser records with the microphone and
 * uploads the file; the service keeps it in the Project's `recordings` folder and imports
 * it like any other audio file, so it can be placed, trimmed, and exported.
 *
 * Browsers write recordings without their length in the file, so FFmpeg copies the
 * sound into a new file (without re-encoding) that has it. The recording is OpenCut's
 * own file: it is deleted with the Project when the Project is deleted permanently.
 */

/** Largest recording accepted: about three hours of speech at the browser's usual rate. */
export const MAX_RECORDING_BYTES = 200 * 1024 * 1024;

/** Recording formats browsers produce, and the file extension each is kept with. */
const FORMATS: Readonly<Record<string, string>> = {
  "audio/webm": "webm",
  "audio/ogg": "ogg",
};

export { RECORDINGS_FOLDER } from "../projects/project-media-folders.js";

export type RecordingMedia = Pick<MediaProcessAdapters, "ffmpeg">;

export interface RecordingServiceOptions {
  readonly storagePaths: StoragePaths;
  readonly projects: ProjectService;
  readonly media: RecordingMedia;
  readonly now?: () => Date;
  readonly createId?: () => string;
  readonly maxBytes?: number;
}

export interface RecordingUpload {
  readonly contentType: string | undefined;
  readonly body: Readable;
  readonly signal?: AbortSignal;
}

/** The recordings folder of a Project. */
export function recordingsFolder(storagePaths: StoragePaths, projectId: string): string {
  return join(getProjectDirectoryPaths(storagePaths, projectId).projectRoot, RECORDINGS_FOLDER);
}

/** How many recordings a Project has, for the permanent-delete warning. */
export async function recordingCount(
  storagePaths: StoragePaths,
  projectId: string,
): Promise<number> {
  try {
    const names = await readdir(recordingsFolder(storagePaths, projectId));
    return names.filter((name) => /\.(webm|ogg)$/i.test(name)).length;
  } catch {
    return 0;
  }
}

function stamp(date: Date): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `${String(date.getFullYear())}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}.${two(date.getMinutes())}.${two(date.getSeconds())}`;
}

function formatOf(contentType: string | undefined): string {
  const mediaType = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  const extension = FORMATS[mediaType];
  if (extension === undefined) {
    throw new ServiceError(
      415,
      SERVICE_ERROR_CODES.unsupportedMediaType,
      "Recordings must be uploaded as audio/webm or audio/ogg.",
    );
  }
  return extension;
}

/** Passes bytes through, failing once more than `limit` have gone by. */
function byteLimit(limit: number): Transform {
  let received = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.byteLength;
      if (received > limit) {
        callback(
          new ServiceError(413, SERVICE_ERROR_CODES.payloadTooLarge, "The recording is too long.", {
            details: { limitBytes: limit },
            headers: { Connection: "close" },
          }),
        );
        return;
      }
      callback(null, chunk);
    },
  });
}

export class RecordingService {
  readonly #storagePaths: StoragePaths;
  readonly #projects: ProjectService;
  readonly #media: RecordingMedia;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #maxBytes: number;

  public constructor(options: RecordingServiceOptions) {
    this.#storagePaths = options.storagePaths;
    this.#projects = options.projects;
    this.#media = options.media;
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
    this.#maxBytes = options.maxBytes ?? MAX_RECORDING_BYTES;
  }

  /** Saves an uploaded recording in the Project and imports it as a Source Asset. */
  public async save(projectId: string, upload: RecordingUpload): Promise<ImportAssetsResponseV1> {
    const extension = formatOf(upload.contentType);
    // Throws PROJECT_NOT_FOUND for unknown or trashed Projects (and checks the id).
    this.#projects.loadProject(projectId);

    const directories = getProjectDirectoryPaths(this.#storagePaths, projectId);
    const policy = createProjectMediaPathPolicy(directories);
    const id = this.#createId();
    const uploaded = join(directories.temporaryRoot, `recording-${id}.upload.${extension}`);
    const fixed = join(directories.temporaryRoot, `recording-${id}.${extension}`);
    const folder = join(directories.projectRoot, RECORDINGS_FOLDER);
    const final = join(folder, `Voice-over ${stamp(this.#now())} ${id.slice(0, 4)}.${extension}`);

    await mkdir(directories.temporaryRoot, { recursive: true });
    try {
      await pipeline(
        upload.body,
        byteLimit(this.#maxBytes),
        createWriteStream(uploaded, { flags: "wx" }),
        {
          ...(upload.signal === undefined ? {} : { signal: upload.signal }),
        },
      );
      try {
        await this.#media.ffmpeg({
          policy,
          inputs: [{ path: uploaded }],
          outputs: [{ path: fixed, options: ["-map", "0:a:0", "-vn", "-c:a", "copy"] }],
          ...(upload.signal === undefined ? {} : { signal: upload.signal }),
        });
      } catch (error) {
        if (isMediaProcessError(error) && error.code === MEDIA_PROCESS_ERROR_CODES.binaryMissing) {
          throw new ServiceError(503, error.code, error.message);
        }
        throw new ServiceError(
          422,
          SERVICE_ERROR_CODES.recordingUnreadable,
          "The recording could not be saved because it has no readable sound. Record it again.",
        );
      }
      await mkdir(folder, { recursive: true });
      await rename(fixed, final);
    } finally {
      await rm(uploaded, { force: true });
      await rm(fixed, { force: true });
    }

    try {
      const result = await this.#projects.importAssets(
        projectId,
        {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          sourceUris: [pathToFileURL(final).href],
          idempotencyKey: `recording-${id}`,
        },
        upload.signal,
      );
      if (result.body.accepted.length === 0) {
        await rm(final, { force: true });
        throw new ServiceError(
          422,
          SERVICE_ERROR_CODES.recordingUnreadable,
          result.body.rejected[0]?.message ??
            "The recording could not be imported. Record it again.",
        );
      }
      return result.body;
    } catch (error) {
      if (!(
        error instanceof ServiceError && error.code === SERVICE_ERROR_CODES.recordingUnreadable
      )) {
        await rm(final, { force: true });
      }
      throw error;
    }
  }
}
