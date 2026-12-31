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
 * Recordings made in the editor: voice-overs (the microphone), screen recordings (the
 * screen, with the microphone and the computer's sound), and camera recordings (the
 * webcam, recorded next to a screen recording). The browser records and uploads the
 * file; the service keeps it in the Project's `recordings` folder and imports it like any
 * other media file, so it can be placed, trimmed, and exported.
 *
 * Browsers write recordings without their length or a seek index in the file, so FFmpeg
 * copies the streams into a new file (without re-encoding) that has them. The recording
 * is OpenCut's own file: it is deleted with the Project when the Project is deleted
 * permanently.
 */

/** What was recorded. It names the file and decides which formats are accepted. */
export type RecordingKind = "voice" | "screen" | "camera";

export const RECORDING_KINDS: readonly RecordingKind[] = ["voice", "screen", "camera"];

/** Largest voice-over accepted: about three hours of speech at the browser's usual rate. */
export const MAX_RECORDING_BYTES = 200 * 1024 * 1024;
/** Largest screen or camera recording: about three hours at a browser's usual 5 Mbit/s. */
export const MAX_VIDEO_RECORDING_BYTES = 8 * 1024 * 1024 * 1024;

/** Formats browsers produce for each kind, and the file extension each is kept with. */
const FORMATS: Readonly<Record<RecordingKind, Readonly<Record<string, string>>>> = {
  voice: { "audio/webm": "webm", "audio/ogg": "ogg" },
  screen: { "video/webm": "webm", "video/x-matroska": "mkv", "video/mp4": "mp4" },
  camera: { "video/webm": "webm", "video/x-matroska": "mkv", "video/mp4": "mp4" },
};

const FILE_NAMES: Readonly<Record<RecordingKind, string>> = {
  voice: "Voice-over",
  screen: "Screen recording",
  camera: "Camera",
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
  readonly maxVideoBytes?: number;
}

export interface RecordingUpload {
  /** Default "voice". */
  readonly kind?: RecordingKind;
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
    return names.filter((name) => /\.(webm|ogg|mkv|mp4)$/i.test(name)).length;
  } catch {
    return 0;
  }
}

function stamp(date: Date): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `${String(date.getFullYear())}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}.${two(date.getMinutes())}.${two(date.getSeconds())}`;
}

function formatOf(kind: RecordingKind, contentType: string | undefined): string {
  const mediaType = contentType?.split(";")[0]?.trim().toLowerCase() ?? "";
  const extension = FORMATS[kind][mediaType];
  if (extension === undefined) {
    throw new ServiceError(
      415,
      SERVICE_ERROR_CODES.unsupportedMediaType,
      `${FILE_NAMES[kind]} recordings must be uploaded as ${Object.keys(FORMATS[kind]).join(" or ")}.`,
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
  readonly #maxVideoBytes: number;

  public constructor(options: RecordingServiceOptions) {
    this.#storagePaths = options.storagePaths;
    this.#projects = options.projects;
    this.#media = options.media;
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
    this.#maxBytes = options.maxBytes ?? MAX_RECORDING_BYTES;
    this.#maxVideoBytes = options.maxVideoBytes ?? MAX_VIDEO_RECORDING_BYTES;
  }

  /** Saves an uploaded recording in the Project and imports it as a Source Asset. */
  public async save(projectId: string, upload: RecordingUpload): Promise<ImportAssetsResponseV1> {
    const kind = upload.kind ?? "voice";
    const extension = formatOf(kind, upload.contentType);
    const video = kind !== "voice";
    // Throws PROJECT_NOT_FOUND for unknown or trashed Projects (and checks the id).
    this.#projects.loadProject(projectId);

    const directories = getProjectDirectoryPaths(this.#storagePaths, projectId);
    const policy = createProjectMediaPathPolicy(directories);
    const id = this.#createId();
    const uploaded = join(directories.temporaryRoot, `recording-${id}.upload.${extension}`);
    const fixed = join(directories.temporaryRoot, `recording-${id}.${extension}`);
    const folder = join(directories.projectRoot, RECORDINGS_FOLDER);
    const final = join(
      folder,
      `${FILE_NAMES[kind]} ${stamp(this.#now())} ${id.slice(0, 4)}.${extension}`,
    );

    await mkdir(directories.temporaryRoot, { recursive: true });
    try {
      await pipeline(
        upload.body,
        byteLimit(video ? this.#maxVideoBytes : this.#maxBytes),
        createWriteStream(uploaded, { flags: "wx" }),
        {
          ...(upload.signal === undefined ? {} : { signal: upload.signal }),
        },
      );
      try {
        await this.#media.ffmpeg({
          policy,
          inputs: [{ path: uploaded }],
          outputs: [
            {
              path: fixed,
              // A video keeps its picture and sound (if any); a voice-over only its sound.
              options: video
                ? ["-map", "0:v:0", "-map", "0:a:0?", "-c", "copy"]
                : ["-map", "0:a:0", "-vn", "-c:a", "copy"],
            },
          ],
          ...(upload.signal === undefined ? {} : { signal: upload.signal }),
        });
      } catch (error) {
        if (isMediaProcessError(error) && error.code === MEDIA_PROCESS_ERROR_CODES.binaryMissing) {
          throw new ServiceError(503, error.code, error.message);
        }
        throw new ServiceError(
          422,
          SERVICE_ERROR_CODES.recordingUnreadable,
          video
            ? "The recording could not be saved because it has no readable picture. Record it again."
            : "The recording could not be saved because it has no readable sound. Record it again.",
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
