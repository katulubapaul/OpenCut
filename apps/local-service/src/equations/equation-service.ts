import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { loadImage, createCanvas } from "@napi-rs/canvas";
import {
  CONTRACT_SCHEMA_VERSION,
  type ImportAssetsResponseV1,
  type RenderEquationRequestV1,
} from "@opencut/contracts";
import { getProjectDirectoryPaths, type StoragePaths } from "@opencut/project-store/paths";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import { EQUATIONS_FOLDER } from "../projects/project-media-folders.js";
import type { MutationResult, ProjectService } from "../projects/project-service.js";

/*
 * Maths equations: LaTeX is typeset by MathJax (its TeX input with the AMS maths and
 * \newcommand, and its SVG output in the New Computer Modern font, on MathJax's own
 * light DOM, so nothing is fetched and no browser is needed), then drawn on
 * @napi-rs/canvas as a picture with a see-through background, kept in the Project's
 * `equations` folder and imported. The editor places it like any other picture.
 *
 * MathJax reads only TeX, which cannot run code or load files: \href, \url and the like
 * are not loaded, and \newcommand expansion is limited by MathJax's own macro limit.
 */

/** Pixels per em of the picture: sharp at 4K when shown at 96 px per em on 1080p. */
export const EQUATION_PX_PER_EM = 192;
/** Biggest picture made (wider or taller equations are drawn smaller). */
const MAX_SIDE_PX = 4_096;
/** Space around the equation, so nothing touches the picture's edge. */
const MARGIN_PX = 24;

interface MathDocument {
  convertPromise(math: string, options: { display: boolean }): Promise<unknown>;
}
interface Adaptor {
  innerHTML(node: unknown): string;
}

let typesetter: Promise<{ document: MathDocument; adaptor: Adaptor }> | null = null;

/** MathJax, set up once and loaded only when the first equation is made. */
function loadTypesetter(): Promise<{ document: MathDocument; adaptor: Adaptor }> {
  typesetter ??= (async () => {
    const [{ mathjax }, { TeX }, { SVG }, { liteAdaptor }, { RegisterHTMLHandler }, font] =
      await Promise.all([
        import("@mathjax/src/js/mathjax.js"),
        import("@mathjax/src/js/input/tex.js"),
        import("@mathjax/src/js/output/svg.js"),
        import("@mathjax/src/js/adaptors/liteAdaptor.js"),
        import("@mathjax/src/js/handlers/html.js"),
        import("@mathjax/mathjax-newcm-font/js/svg.js"),
        import("@mathjax/src/js/input/tex/base/BaseConfiguration.js"),
        import("@mathjax/src/js/input/tex/ams/AmsConfiguration.js"),
        import("@mathjax/src/js/input/tex/newcommand/NewcommandConfiguration.js"),
        // Loads the font's extra parts (other alphabets, rarer symbols) from its package.
        import("@mathjax/src/js/util/asyncLoad/esm.js"),
      ]);
    const adaptor = liteAdaptor();
    RegisterHTMLHandler(adaptor);
    const document = mathjax.document("", {
      InputJax: new TeX({ packages: ["base", "ams", "newcommand"] }),
      OutputJax: new SVG({ fontCache: "local", fontData: font.MathJaxNewcmFont }),
    }) as unknown as MathDocument;
    return { document, adaptor: adaptor as unknown as Adaptor };
  })();
  return typesetter;
}

/** The SVG of an equation in `color`, with its size in pixels, or MathJax's error. */
export async function equationSvg(
  latex: string,
  color: string,
): Promise<{ svg: string; width: number; height: number } | { error: string }> {
  const { document, adaptor } = await loadTypesetter();
  const markup = adaptor.innerHTML(await document.convertPromise(latex, { display: true }));
  const error = /data-mjx-error="([^"]*)"/.exec(markup);
  if (error !== null) {
    return { error: (error[1] ?? "").replace(/&quot;/g, '"').replace(/&amp;/g, "&") };
  }
  const box = /viewBox="([-\d.]+) ([-\d.]+) ([\d.]+) ([\d.]+)"/.exec(markup);
  if (box === null) return { error: "The equation could not be drawn." };
  const em = Math.min(
    EQUATION_PX_PER_EM,
    ((MAX_SIDE_PX - 2 * MARGIN_PX) * 1000) / Math.max(Number(box[3]), Number(box[4])),
  );
  const width = Math.max(1, Math.ceil((Number(box[3]) / 1000) * em));
  const height = Math.max(1, Math.ceil((Number(box[4]) / 1000) * em));
  const svg = markup
    .replace(/ width="[^"]*ex"/, ` width="${String(width)}"`)
    .replace(/ height="[^"]*ex"/, ` height="${String(height)}"`)
    .replace(/ style="vertical-align:[^"]*"/, "")
    .replace(/currentColor/g, color);
  return { svg, width, height };
}

/** A PNG of the equation with a see-through background and a margin. */
export async function equationPng(
  latex: string,
  color: string,
): Promise<Buffer | { error: string }> {
  const made = await equationSvg(latex, color);
  if ("error" in made) return made;
  const image = await loadImage(Buffer.from(made.svg));
  const canvas = createCanvas(made.width + 2 * MARGIN_PX, made.height + 2 * MARGIN_PX);
  canvas.getContext("2d").drawImage(image, MARGIN_PX, MARGIN_PX, made.width, made.height);
  return canvas.toBuffer("image/png");
}

export interface EquationServiceOptions {
  readonly storagePaths: StoragePaths;
  readonly projects: ProjectService;
  readonly createId?: () => string;
}

export class EquationService {
  readonly #options: EquationServiceOptions;
  readonly #createId: () => string;

  public constructor(options: EquationServiceOptions) {
    this.#options = options;
    this.#createId = options.createId ?? randomUUID;
  }

  public async render(
    projectId: string,
    body: RenderEquationRequestV1,
    signal?: AbortSignal,
  ): Promise<MutationResult<ImportAssetsResponseV1>> {
    this.#options.projects.loadProject(projectId);
    const png = await equationPng(body.latex, body.color);
    if (!Buffer.isBuffer(png)) {
      throw new ServiceError(
        422,
        SERVICE_ERROR_CODES.equationInvalid,
        `The equation has a mistake: ${png.error}.`,
      );
    }
    const id = this.#createId();
    const directories = getProjectDirectoryPaths(this.#options.storagePaths, projectId);
    const folder = join(directories.projectRoot, EQUATIONS_FOLDER);
    const file = join(folder, `Equation ${id.slice(0, 8)}.png`);
    await mkdir(folder, { recursive: true });
    await writeFile(file, png);
    try {
      const result = await this.#options.projects.importAssets(
        projectId,
        {
          schemaVersion: CONTRACT_SCHEMA_VERSION,
          sourceUris: [pathToFileURL(file).href],
          idempotencyKey: `equation-${id}`,
        },
        signal,
      );
      if (result.body.accepted.length === 0) {
        throw new ServiceError(
          422,
          SERVICE_ERROR_CODES.equationInvalid,
          result.body.rejected[0]?.message ?? "The equation picture could not be imported.",
        );
      }
      return result;
    } catch (error) {
      await rm(file, { force: true });
      throw error;
    }
  }
}
