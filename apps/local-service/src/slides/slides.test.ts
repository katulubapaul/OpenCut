import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { loadImage, createCanvas } from "@napi-rs/canvas";
import { CONTRACT_SCHEMA_VERSION, ImportAssetsResponseV1Schema } from "@opencut/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { LocalServiceHandle } from "../server.js";
import { startProjectService } from "../projects/project-api.js";

const run = promisify(execFile);
const ffmpeg = await run("ffprobe", ["-hide_banner", "-version"]).then(
  () => true,
  () => false,
);

/** A small PDF: 960x540 pt pages (16:9), each with a coloured box and a Helvetica title. */
function makePdf(pages: readonly { title: string; color: string }[], size = "960 540"): Buffer {
  const objects: string[] = [];
  const add = (body: string) => objects.push(body);
  const font = add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const contents = pages.map((page) => {
    const stream = `${page.color} rg 60 60 300 200 re f 0 0 0 rg BT /F1 48 Tf 60 420 Td (${page.title}) Tj ET`;
    return add(`<< /Length ${String(stream.length)} >>\nstream\n${stream}\nendstream`);
  });
  const pagesId = objects.length + pages.length + 1;
  const kids = contents.map((content) =>
    add(
      `<< /Type /Page /Parent ${String(pagesId)} 0 R /MediaBox [0 0 ${size}] /Contents ${String(content)} 0 R /Resources << /Font << /F1 ${String(font)} 0 R >> >> >>`,
    ),
  );
  add(
    `<< /Type /Pages /Kids [${kids.map((kid) => `${String(kid)} 0 R`).join(" ")}] /Count ${String(kids.length)} >>`,
  );
  const catalog = add(`<< /Type /Catalog /Pages ${String(pagesId)} 0 R >>`);
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(out.length);
    out += `${String(index + 1)} 0 obj\n${body}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${String(objects.length + 1)}\n0000000000 65535 f \n`;
  out += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  out += `trailer\n<< /Size ${String(objects.length + 1)} /Root ${String(catalog)} 0 R >>\nstartxref\n${String(xref)}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}

let root: string;
let service: LocalServiceHandle;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "opencut-slides-"));
  await mkdir(join(root, "media"));
  ({ handle: service } = await startProjectService(
    { dataRoot: join(root, "data") },
    { assetImport: { mediaRoots: [join(root, "media")] } },
  ));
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

async function project() {
  const created = await post(
    "/api/projects",
    { schemaVersion: CONTRACT_SCHEMA_VERSION, name: "Lesson", autosaveInactivityMs: 2_000 },
    "create",
  );
  return ((await created.json()) as { snapshot: { projectId: string } }).snapshot.projectId;
}

const importSlides = (projectId: string, path: string) =>
  post(`/api/projects/${projectId}/slides`, {
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    sourceUri: pathToFileURL(path).href,
  });

/** The colour of one pixel of a PNG file, as [r, g, b]. */
async function pixel(file: string, x: number, y: number): Promise<number[]> {
  const image = await loadImage(file);
  const canvas = createCanvas(image.width, image.height);
  const context = canvas.getContext("2d");
  context.drawImage(image, 0, 0);
  return [...context.getImageData(x, y, 1, 1).data.slice(0, 3)];
}

const near = (actual: number[], expected: number[]) =>
  actual.every((value, index) => Math.abs(value - expected[index]!) <= 3);

describe.skipIf(!ffmpeg)("importing slides from a PDF", () => {
  it("draws each page as a 1920x1080 picture and imports them in page order", async () => {
    const pdf = join(root, "media", "Fractions deck.pdf");
    await writeFile(
      pdf,
      makePdf([
        { title: "Fractions", color: "0.24 0.35 1" },
        { title: "Halves", color: "1 0.44 0.26" },
        { title: "Quarters", color: "0.26 0.63 0.28" },
      ]),
    );
    const projectId = await project();
    const response = await importSlides(projectId, pdf);
    expect(response.status).toBe(201);
    const result = ImportAssetsResponseV1Schema.parse(await response.json());
    expect(result.rejected).toEqual([]);
    expect(result.accepted.map((entry) => entry.displayName)).toEqual([
      "Slide 1.png",
      "Slide 2.png",
      "Slide 3.png",
    ]);
    const colours = [
      [61, 89, 255],
      [255, 112, 66],
      [66, 161, 71],
    ];
    for (const [index, entry] of result.accepted.entries()) {
      expect(entry.asset.kind).toBe("image");
      const stream = entry.asset.probe.streams[0]!;
      expect([stream.width, stream.height]).toEqual([1920, 1080]);
      const file = fileURLToPath(entry.asset.sourceUri);
      expect(file).toContain(join("slides", "Fractions deck "));
      // The box (60..360 x 60..260 pt from the bottom left) is drawn at twice the size.
      expect(near(await pixel(file, 400, 800), colours[index]!)).toBe(true);
      // The page background is white.
      expect(near(await pixel(file, 1800, 100), [255, 255, 255])).toBe(true);
    }
    const projectRoot = join(root, "data", "projects", projectId);
    expect(await readdir(join(projectRoot, "slides"))).toHaveLength(1);
    expect(await readdir(join(projectRoot, "temporary"))).toEqual([]);
  }, 60_000);

  it("fits portrait pages inside the frame with even sizes", async () => {
    const pdf = join(root, "media", "handout.pdf");
    await writeFile(pdf, makePdf([{ title: "A4", color: "0 0 0" }], "595 842"));
    const projectId = await project();
    const response = await importSlides(projectId, pdf);
    expect(response.status).toBe(201);
    const stream = ImportAssetsResponseV1Schema.parse(await response.json()).accepted[0]!.asset
      .probe.streams[0]!;
    expect(stream.height).toBe(1080);
    expect(stream.width).toBe(764);
  }, 60_000);

  it("refuses files that are not PDFs, folders it may not read and missing files", async () => {
    const projectId = await project();
    const notPdf = join(root, "media", "notes.pdf");
    await writeFile(notPdf, "just some text");
    const broken = join(root, "media", "broken.pdf");
    await writeFile(broken, "%PDF-1.4\nthis is not really a PDF\n");
    const outside = join(root, "outside.pdf");
    await writeFile(outside, makePdf([{ title: "Hi", color: "0 0 0" }]));

    const long = join(root, "media", "long.pdf");
    await writeFile(
      long,
      makePdf(Array.from({ length: 301 }, () => ({ title: "Page", color: "0 0 0" }))),
    );

    expect((await importSlides(projectId, long)).status).toBe(413);
    expect((await importSlides(projectId, notPdf)).status).toBe(422);
    expect((await importSlides(projectId, broken)).status).toBe(422);
    expect((await importSlides(projectId, outside)).status).toBe(403);
    expect((await importSlides(projectId, join(root, "media", "gone.pdf"))).status).toBe(404);
    const badBody = await post(`/api/projects/${projectId}/slides`, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
    });
    expect(badBody.status).toBe(400);

    const projectRoot = join(root, "data", "projects", projectId);
    expect(await readdir(join(projectRoot, "temporary"))).toEqual([]);
    const slides = await readdir(join(projectRoot, "slides")).catch(() => []);
    expect(slides).toEqual([]);
  }, 60_000);
});
