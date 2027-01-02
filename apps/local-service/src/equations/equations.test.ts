import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { createCanvas, loadImage } from "@napi-rs/canvas";
import { CONTRACT_SCHEMA_VERSION, ImportAssetsResponseV1Schema } from "@opencut/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LocalServiceHandle } from "../server.js";
import { startProjectService } from "../projects/project-api.js";
import { equationSvg } from "./equation-service.js";

const ffprobe = await promisify(execFile)("ffprobe", ["-version"]).then(
  () => true,
  () => false,
);

let root: string;
let service: LocalServiceHandle;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "opencut-equations-"));
  ({ handle: service } = await startProjectService({ dataRoot: join(root, "data") }, {}));
});

afterEach(async () => {
  await service.close();
  await rm(root, { recursive: true, force: true });
});

function post(path: string, body: unknown, key?: string) {
  return fetch(`${service.origin}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${service.sessionToken}`,
      "Content-Type": "application/json",
      ...(key === undefined ? {} : { "Idempotency-Key": key }),
    },
    body: JSON.stringify(body),
  });
}

describe("maths equations", () => {
  it("typesets LaTeX, and names the mistake in LaTeX that is wrong", async () => {
    const made = await equationSvg("x = \\frac{-b \\pm \\sqrt{b^2-4ac}}{2a}", "#ffcc00");
    if ("error" in made) throw new Error(made.error);
    // About 9.2 em wide and 2.3 em high, at 192 px per em.
    expect(made.width).toBeGreaterThan(1700);
    expect(made.width).toBeLessThan(1800);
    expect(made.height).toBeGreaterThan(420);
    expect(made.svg).toContain('fill="#ffcc00"');
    expect(made.svg).not.toContain("currentColor");
    expect(await equationSvg("\\frac{1}{", "#ffffff")).toEqual({ error: "Missing close brace" });
    expect(await equationSvg("\\notacommand", "#ffffff")).toEqual({
      error: "Undefined control sequence \\notacommand",
    });
    // Recursive macros stop with MathJax's limit; commands that open links are not loaded.
    expect(await equationSvg("\\newcommand{\\a}{\\a}\\a", "#ffffff")).toEqual({
      error: "MathJax maximum macro substitution count exceeded; is here a recursive macro call?",
    });
    expect(await equationSvg("\\href{https://example.com}{x}", "#ffffff")).toEqual({
      error: "Undefined control sequence \\href",
    });
    // Letters beyond the font's first part load from the font package.
    expect("error" in (await equationSvg("\\mathcal{A} \\sum \\alpha \\text{é}", "#ffffff"))).toBe(
      false,
    );
    // AMS maths and \\newcommand work.
    const aligned = await equationSvg(
      "\\newcommand{\\half}{\\tfrac12}\\begin{aligned} a &= \\half \\\\ b &= 2a \\end{aligned}",
      "#ffffff",
    );
    expect("error" in aligned).toBe(false);
  });

  // Importing reads the picture with FFprobe.
  it.skipIf(!ffprobe)(
    "makes a see-through picture in the project and imports it, or explains a mistake",
    async () => {
      const created = await post(
        "/api/projects",
        { schemaVersion: CONTRACT_SCHEMA_VERSION, name: "Maths", autosaveInactivityMs: 2_000 },
        "create",
      );
      const projectId = ((await created.json()) as { snapshot: { projectId: string } }).snapshot
        .projectId;
      const response = await post(`/api/projects/${projectId}/equations`, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        latex: "\\frac{1}{2} = \\frac{2}{4}",
        color: "#ffffff",
      });
      expect(response.status).toBe(201);
      const asset = ImportAssetsResponseV1Schema.parse(await response.json()).accepted[0]!.asset;
      expect(asset.kind).toBe("image");
      const file = fileURLToPath(asset.sourceUri);
      expect(file).toContain(join("equations", "Equation "));
      const image = await loadImage(file);
      const canvas = createCanvas(image.width, image.height);
      const context = canvas.getContext("2d");
      context.drawImage(image, 0, 0);
      const pixels = context.getImageData(0, 0, image.width, image.height).data;
      let opaque = 0;
      let white = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        if (pixels[i + 3]! > 200) {
          opaque += 1;
          if (pixels[i]! > 240 && pixels[i + 1]! > 240 && pixels[i + 2]! > 240) white += 1;
        }
      }
      // The corner is see-through; the strokes are white; most of the picture is empty.
      expect(pixels[3]).toBe(0);
      expect(white / opaque).toBeGreaterThan(0.95);
      expect(opaque / (pixels.length / 4)).toBeLessThan(0.3);

      const wrong = await post(`/api/projects/${projectId}/equations`, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        latex: "\\frac{1}{",
        color: "#ffffff",
      });
      expect(wrong.status).toBe(422);
      expect(((await wrong.json()) as { error: { message: string } }).error.message).toBe(
        "The equation has a mistake: Missing close brace.",
      );
      expect(await readdir(join(root, "data", "projects", projectId, "equations"))).toHaveLength(1);
    },
  );
});
