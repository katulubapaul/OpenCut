import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, extname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  CONTRACT_SCHEMA_VERSION,
  type ImportAssetsResponseV1,
  type ImportSlidesRequestV1,
} from "@opencut/contracts";
import {
  createProjectMediaPathPolicy,
  isMediaProcessError,
  resolveMediaInputPath,
} from "@opencut/media-process";
import { getProjectDirectoryPaths, type StoragePaths } from "@opencut/project-store/paths";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import { SLIDES_FOLDER } from "../projects/project-media-folders.js";
import type { MutationResult, ProjectService } from "../projects/project-service.js";

/*
 * Slides from a PDF: PowerPoint, Keynote, Google Slides and LibreOffice all export PDF.
 * Each page is drawn as a PNG picture by pdf.js (Mozilla's PDF renderer) on
 * @napi-rs/canvas, at a size that fills the 1920x1080 canvas (or 3840x2160 for 4K-ready
 * slides), kept in the Project's `slides` folder and imported, in page order, so the
 * editor can place them on the Timeline. The PDF itself is only read.
 *
 * The PDF is untrusted: pdf.js runs with JavaScript evaluation off, no network (fonts
 * and character maps come from its own package), and the file size and page count are limited.
 */

/** Largest PDF read, and most pages drawn from one. */
export const MAX_SLIDES_PDF_BYTES = 300 * 1024 * 1024;
export const MAX_SLIDES = 300;

/** Slides are drawn to fit this box, keeping their shape. */
const FIT = { width: 1920, height: 1080 };

export interface SlidesServiceOptions {
  readonly storagePaths: StoragePaths;
  readonly projects: ProjectService;
  /** Folders the PDF may be read from (the import folders). */
  readonly mediaRoots: readonly string[];
  readonly createId?: () => string;
}

const require = createRequire(import.meta.url);
/** pdf.js's font and character map data, which some PDFs need to show their text. */
function pdfjsData(folder: "standard_fonts" | "cmaps"): string {
  return `${join(dirname(require.resolve("pdfjs-dist/package.json")), folder)}/`;
}

interface PdfPage {
  getViewport(options: { scale: number }): { width: number; height: number };
  render(options: { canvasContext: unknown; viewport: unknown; canvas: unknown }): {
    promise: Promise<void>;
  };
  cleanup(): void;
}
interface PdfDocument {
  readonly numPages: number;
  getPage(number: number): Promise<PdfPage>;
  readonly canvasFactory: {
    create(
      width: number,
      height: number,
    ): {
      canvas: { toBuffer(type: "image/png"): Buffer };
      context: unknown;
    };
  };
}
interface PdfLoadingTask {
  readonly promise: Promise<PdfDocument>;
  destroy(): Promise<void>;
}

async function openPdf(data: Uint8Array): Promise<PdfLoadingTask> {
  const pdfjs = (await import("pdfjs-dist/legacy/build/pdf.mjs")) as unknown as {
    getDocument(options: Record<string, unknown>): PdfLoadingTask;
  };
  return pdfjs.getDocument({
    data,
    isEvalSupported: false,
    // Node has no FontFace: glyphs are drawn as paths, which draws every font correctly.
    disableFontFace: true,
    useSystemFonts: false,
    standardFontDataUrl: pdfjsData("standard_fonts"),
    cMapUrl: pdfjsData("cmaps"),
    cMapPacked: true,
    verbosity: 0,
  });
}

export class SlidesService {
  readonly #options: SlidesServiceOptions;
  readonly #createId: () => string;

  public constructor(options: SlidesServiceOptions) {
    this.#options = options;
    this.#createId = options.createId ?? randomUUID;
  }

  public async importSlides(
    projectId: string,
    body: ImportSlidesRequestV1,
    signal?: AbortSignal,
  ): Promise<MutationResult<ImportAssetsResponseV1>> {
    this.#options.projects.loadProject(projectId);
    const directories = getProjectDirectoryPaths(this.#options.storagePaths, projectId);
    const policy = createProjectMediaPathPolicy(directories, {
      mediaRoots: this.#options.mediaRoots,
    });
    let path: string;
    try {
      path = await resolveMediaInputPath(policy, body.sourceUri);
    } catch (error) {
      if (isMediaProcessError(error)) {
        throw new ServiceError(
          error.code === "MEDIA_PATH_REJECTED" ? 403 : 404,
          error.code === "MEDIA_PATH_REJECTED"
            ? SERVICE_ERROR_CODES.pathOutsideAllowedRoot
            : SERVICE_ERROR_CODES.notFound,
          error.code === "MEDIA_PATH_REJECTED"
            ? "OpenCut may not read files in that folder. Add it in the settings, or move the PDF."
            : "The PDF was not found.",
        );
      }
      throw error;
    }
    if ((await stat(path)).size > MAX_SLIDES_PDF_BYTES) {
      throw new ServiceError(413, SERVICE_ERROR_CODES.payloadTooLarge, "The PDF is too large.");
    }
    const bytes = await readFile(path);
    if (!bytes.subarray(0, 1024).toString("latin1").includes("%PDF-")) {
      throw new ServiceError(
        422,
        SERVICE_ERROR_CODES.slidesUnreadable,
        "This is not a PDF. Export the slides as PDF from PowerPoint, Keynote or Google Slides.",
      );
    }

    const task = await openPdf(new Uint8Array(bytes));
    let document: PdfDocument;
    try {
      document = await task.promise;
    } catch (error) {
      await task.destroy().catch(() => undefined);
      const message = error instanceof Error ? error.name : "";
      throw new ServiceError(
        422,
        SERVICE_ERROR_CODES.slidesUnreadable,
        message === "PasswordException"
          ? "The PDF is protected by a password. Export it again without one."
          : "The PDF could not be read. Export it again from the presentation app.",
      );
    }
    const id = this.#createId();
    const deck =
      basename(path, extname(path))
        .replace(/[^\p{L}\p{N} ._-]+/gu, " ")
        .trim()
        .slice(0, 80) || "Slides";
    const folder = join(directories.projectRoot, SLIDES_FOLDER, `${deck} ${id.slice(0, 4)}`);
    const working = join(directories.temporaryRoot, `slides-${id}`);
    const pages = document.numPages;
    if (pages > MAX_SLIDES) {
      await task.destroy().catch(() => undefined);
      throw new ServiceError(
        413,
        SERVICE_ERROR_CODES.payloadTooLarge,
        `The PDF has ${String(pages)} pages. OpenCut imports up to ${String(MAX_SLIDES)} slides at a time; split the PDF.`,
      );
    }
    const digits = String(pages).length;
    const files: string[] = [];
    try {
      await mkdir(working, { recursive: true });
      for (let number = 1; number <= pages; number += 1) {
        if (signal?.aborted === true) throw signal.reason;
        const page = await document.getPage(number);
        const natural = page.getViewport({ scale: 1 });
        const scale = Math.min(FIT.width / natural.width, FIT.height / natural.height);
        const viewport = page.getViewport({ scale });
        // Even sizes, which video encoders need.
        const width = Math.max(2, Math.round(viewport.width / 2) * 2);
        const height = Math.max(2, Math.round(viewport.height / 2) * 2);
        const { canvas, context } = document.canvasFactory.create(width, height);
        await page.render({ canvasContext: context, viewport, canvas }).promise;
        const file = join(working, `Slide ${String(number).padStart(digits, "0")}.png`);
        await writeFile(file, canvas.toBuffer("image/png"));
        files.push(file);
        page.cleanup();
      }
    } catch (error) {
      await rm(working, { recursive: true, force: true });
      if (error instanceof ServiceError || signal?.aborted === true) throw error;
      throw new ServiceError(
        422,
        SERVICE_ERROR_CODES.slidesUnreadable,
        "A page of the PDF could not be drawn. Export it again from the presentation app.",
      );
    } finally {
      await task.destroy().catch(() => undefined);
    }
    if (files.length === 0) {
      await rm(working, { recursive: true, force: true });
      throw new ServiceError(422, SERVICE_ERROR_CODES.slidesUnreadable, "The PDF has no pages.");
    }
    await mkdir(dirname(folder), { recursive: true });
    await rename(working, folder);

    try {
      const result = await this.#options.projects.importAssets(
        projectId,
        {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          sourceUris: files.map((file) => pathToFileURL(join(folder, basename(file))).href),
          idempotencyKey: `slides-${id}`,
        },
        signal,
      );
      if (result.body.accepted.length === 0) {
        await rm(folder, { recursive: true, force: true });
        throw new ServiceError(
          422,
          SERVICE_ERROR_CODES.slidesUnreadable,
          result.body.rejected[0]?.message ?? "The slides could not be imported.",
        );
      }
      return result;
    } catch (error) {
      await rm(folder, { recursive: true, force: true });
      throw error;
    }
  }
}
