import { randomUUID } from "node:crypto";
import { availableParallelism } from "node:os";
import { mkdir, readdir, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { PrivacyKind, PrivacyScanRequestV1, PrivacyScanResponseV1 } from "@opencut/contracts";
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
import { findInLine, maskPreview, type OcrWord } from "./detect.js";

/*
 * Finding private information in a screen recording, on this computer. FFmpeg takes one
 * frame a second, drops the ones that look like the frame before (a screen recording is
 * mostly still), and enlarges small pictures so their text can be read. Tesseract (via
 * tesseract.js, with its English model in the app) reads the text of each frame, and
 * detect.ts picks out what looks private. The same thing seen in the same place in
 * frames that follow each other is one finding, from the second before it was first seen
 * until the picture next changes without it.
 *
 * Nothing leaves the computer, and the text read is not stored or logged: findings carry
 * only a masked preview.
 */

export type PrivacyScanMedia = Pick<MediaProcessAdapters, "ffmpeg">;

export interface OcrLine {
  readonly words: readonly OcrWord[];
}

/** Reads the text lines of one picture file. */
export type ReadText = (path: string) => Promise<OcrLine[]>;

export interface TextReader {
  readonly read: ReadText;
  close(): Promise<void>;
}

export interface PrivacyScanServiceOptions {
  readonly storagePaths: StoragePaths;
  readonly projects: ProjectService;
  readonly media: PrivacyScanMedia;
  readonly mediaRoots: readonly string[];
  /** Tesseract by default; tests substitute their own. */
  readonly createReader?: () => Promise<TextReader>;
  readonly createId?: () => string;
}

const require = createRequire(import.meta.url);

/** The English model: 3 MB, the "best" network with integer weights, as fast as "fast". */
export function tesseractLanguagePath(): string {
  return `${join(dirname(require.resolve("@tesseract.js-data/eng/package.json")), "4.0.0_best_int")}/`;
}

interface TesseractWord {
  readonly text: string;
  readonly bbox: { x0: number; y0: number; x1: number; y1: number };
}
interface TesseractResult {
  readonly data: {
    readonly blocks:
      | readonly {
          readonly paragraphs: readonly {
            readonly lines: readonly { readonly words: readonly TesseractWord[] }[];
          }[];
        }[]
      | null;
  };
}

/** Tesseract workers, one per spare processor core up to three. */
export async function createTesseractReader(): Promise<TextReader> {
  const tesseract = (await import("tesseract.js")) as unknown as {
    createWorker(
      language: string,
      oem: number,
      options: Record<string, unknown>,
    ): Promise<{
      recognize(image: string, options: object, output: object): Promise<TesseractResult>;
      terminate(): Promise<unknown>;
    }>;
    createScheduler(): {
      addWorker(worker: unknown): void;
      addJob(
        action: "recognize",
        image: string,
        options: object,
        output: object,
      ): Promise<TesseractResult>;
      terminate(): Promise<unknown>;
    };
  };
  const count = Math.max(1, Math.min(3, availableParallelism() - 1));
  const scheduler = tesseract.createScheduler();
  const workers = await Promise.all(
    Array.from({ length: count }, () =>
      tesseract.createWorker("eng", 1, {
        langPath: tesseractLanguagePath(),
        gzip: true,
        // Nothing is written next to the app or fetched from the network.
        cacheMethod: "none",
        // Without a handler, a failed job is also thrown from the worker's message
        // handler, which would stop the whole service. The job's promise still rejects.
        errorHandler: () => undefined,
      }),
    ),
  );
  for (const worker of workers) scheduler.addWorker(worker);
  return {
    async read(path) {
      const { data } = await scheduler.addJob("recognize", path, {}, { blocks: true });
      return (data.blocks ?? []).flatMap((block) =>
        block.paragraphs.flatMap((paragraph) =>
          paragraph.lines.map((line) => ({
            words: line.words
              .filter((word) => word.text.trim() !== "")
              .map((word) => ({ text: word.text.trim(), ...word.bbox })),
          })),
        ),
      );
    },
    async close() {
      await scheduler.terminate();
    },
  };
}

/** Frames of one second each, at most this many per scan (half an hour, all changing). */
const MAX_FRAMES = 1_800;

interface Open {
  kind: PrivacyKind;
  preview: string;
  startUs: number;
  box: { x0: number; y0: number; x1: number; y1: number };
  lastBox: { x0: number; y0: number; x1: number; y1: number };
}

const overlaps = (a: Open["box"], b: Open["box"]) =>
  a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;

type Box = Open["box"];

export interface FrameFindings {
  /** From the start of the scan. */
  readonly atUs: number;
  readonly found: readonly {
    readonly kind: PrivacyKind;
    readonly text: string;
    readonly box: Box;
  }[];
}

export interface JoinedFinding {
  readonly kind: PrivacyKind;
  readonly preview: string;
  readonly startUs: number;
  readonly endUs: number;
  /** Every place it was seen, together. */
  readonly box: Box;
}

/**
 * Turns per-frame findings into findings over time. `frames` are the kept frames in time
 * order; between two kept frames the picture did not change. A finding is the same one
 * in the next frame when it is of the same kind and overlaps where it was last seen (OCR
 * may read its text a little differently each time).
 */
export function joinFindings(
  frames: readonly FrameFindings[],
  endUs: number,
  stepUs = 1_000_000,
): JoinedFinding[] {
  const done: JoinedFinding[] = [];
  let open: Open[] = [];
  const close = (item: Open, atUs: number) =>
    done.push({
      kind: item.kind,
      preview: item.preview,
      startUs: item.startUs,
      endUs: Math.min(endUs, atUs),
      box: item.box,
    });
  for (const frame of frames) {
    const next: Open[] = [];
    for (const found of frame.found) {
      const index = open.findIndex(
        (item) => item.kind === found.kind && overlaps(item.lastBox, found.box),
      );
      const item = index >= 0 ? open.splice(index, 1)[0] : undefined;
      if (item !== undefined) {
        item.box = {
          x0: Math.min(item.box.x0, found.box.x0),
          y0: Math.min(item.box.y0, found.box.y0),
          x1: Math.max(item.box.x1, found.box.x1),
          y1: Math.max(item.box.y1, found.box.y1),
        };
        item.lastBox = found.box;
        next.push(item);
      } else {
        next.push({
          kind: found.kind,
          preview: maskPreview(found.text),
          // It may have appeared up to a frame earlier.
          startUs: Math.max(0, frame.atUs - stepUs),
          box: found.box,
          lastBox: found.box,
        });
      }
    }
    // Not in this frame: it lasted until this frame.
    for (const item of open) close(item, frame.atUs);
    open = next;
  }
  for (const item of open) close(item, endUs);
  return done.sort((a, b) => a.startUs - b.startUs || a.box.y0 - b.box.y0);
}

/** The size of the frames read: the video's, enlarged as the scan enlarges it. */
export function scannedFrameSize(width: number, height: number): { width: number; height: number } {
  const scaled = width < 1600 ? width * 2 : Math.min(width, 2560);
  // scale=...:-2 keeps the shape, with an even height.
  return { width: scaled, height: Math.round((height * scaled) / width / 2) * 2 };
}

export class PrivacyScanService {
  readonly #options: PrivacyScanServiceOptions;
  readonly #createId: () => string;

  public constructor(options: PrivacyScanServiceOptions) {
    this.#options = options;
    this.#createId = options.createId ?? randomUUID;
  }

  public async scan(
    projectId: string,
    body: PrivacyScanRequestV1,
    signal?: AbortSignal,
  ): Promise<PrivacyScanResponseV1> {
    const snapshot = this.#options.projects.loadProject(projectId);
    const asset = snapshot.assets[body.assetId];
    if (asset === undefined) {
      throw new ServiceError(404, SERVICE_ERROR_CODES.notFound, "That file is not in the project.");
    }
    if (asset.kind !== "video" || asset.availability !== "available") {
      throw new ServiceError(
        422,
        SERVICE_ERROR_CODES.invalidRequest,
        asset.kind !== "video"
          ? "Only videos can be scanned for private information."
          : "The video is missing, so it cannot be scanned. Relink it first.",
      );
    }
    const durationUs = Math.min(body.sourceDurationUs, asset.probe.durationUs - body.sourceStartUs);
    if (durationUs <= 0) {
      throw new ServiceError(
        422,
        SERVICE_ERROR_CODES.invalidRequest,
        "That part is past the end of the video.",
      );
    }
    const directories = getProjectDirectoryPaths(this.#options.storagePaths, projectId);
    const policy = createProjectMediaPathPolicy(directories, {
      mediaRoots: [
        ...this.#options.mediaRoots,
        ...PROJECT_MEDIA_FOLDERS.map((folder) => join(directories.projectRoot, folder)),
      ],
    });
    const working = join(directories.temporaryRoot, `privacy-${this.#createId()}`);
    await mkdir(working, { recursive: true });
    let reader: TextReader | null = null;
    try {
      await this.#options.media.ffmpeg({
        policy,
        inputs: [
          {
            path: fileURLToPath(asset.sourceUri),
            options: [
              "-ss",
              (body.sourceStartUs / 1e6).toFixed(6),
              "-t",
              (durationUs / 1e6).toFixed(6),
            ],
          },
        ],
        outputs: [
          {
            path: join(working, "%d.png"),
            options: [
              "-an",
              "-vf",
              // One a second; only frames that changed; small pictures enlarged to read.
              "fps=1,mpdecimate,scale='if(lt(iw,1600),iw*2,min(iw,2560))':-2:flags=bicubic",
              ...["-fps_mode", "vfr", "-frame_pts", "1", "-frames:v", String(MAX_FRAMES)],
            ],
          },
        ],
        limits: { timeoutMs: 60 * 60 * 1000 },
        ...(signal === undefined ? {} : { signal }),
      });
      const files = (await readdir(working))
        .filter((name) => /^\d+\.png$/.test(name))
        .map((name) => ({ name, second: Number(name.slice(0, -4)) }))
        .sort((a, b) => a.second - b.second);
      reader = await (this.#options.createReader ?? createTesseractReader)();
      const activeReader = reader;
      const frames = await Promise.all(
        files.map(async (file) => {
          if (signal?.aborted === true) throw signal.reason;
          const lines = await activeReader.read(join(working, file.name));
          return {
            atUs: file.second * 1_000_000,
            found: lines.flatMap((line) => findInLine(line.words)),
          };
        }),
      );
      const stream = asset.probe.streams.find((item) => item.kind === "video");
      const size = scannedFrameSize(stream?.width ?? 1920, stream?.height ?? 1080);
      const joined = joinFindings(frames, durationUs);
      return {
        framesRead: frames.length,
        findings: joined.map((item) => {
          // A margin of a third of the text's height, so edges and descenders are covered.
          const pad = (item.box.y1 - item.box.y0) / 3 + 2;
          const x0 = Math.max(0, item.box.x0 - pad) / size.width;
          const y0 = Math.max(0, item.box.y0 - pad) / size.height;
          const x1 = Math.min(size.width, item.box.x1 + pad) / size.width;
          const y1 = Math.min(size.height, item.box.y1 + pad) / size.height;
          return {
            kind: item.kind,
            preview: item.preview,
            startUs: body.sourceStartUs + item.startUs,
            endUs: body.sourceStartUs + Math.max(item.endUs, item.startUs + 1),
            region: { x: x0, y: y0, width: Math.max(0, x1 - x0), height: Math.max(0, y1 - y0) },
          };
        }),
      };
    } catch (error) {
      if (isMediaProcessError(error) && error.code === MEDIA_PROCESS_ERROR_CODES.binaryMissing) {
        throw new ServiceError(503, error.code, error.message);
      }
      if (error instanceof ServiceError || signal?.aborted === true) throw error;
      throw new ServiceError(
        422,
        SERVICE_ERROR_CODES.privacyScanUnavailable,
        "The video could not be scanned. Check that it plays, then try again.",
      );
    } finally {
      await reader?.close().catch(() => undefined);
      await rm(working, { recursive: true, force: true });
    }
  }
}
