/*
 * Transition drawing in a real browser (Requirements 4.1, 4.4): the editor's WebGL
 * transition drawing paints both sides on 2D surfaces, blends them with the xfade
 * shaders, and the result is drawn back onto a 2D canvas, as the Preview does.
 *
 * Skipped unless Chromium is available. Set OPENCUT_CHROMIUM_PATH to a Chromium or
 * chrome-headless-shell executable, or install Playwright's Chromium.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, type Browser, type Page } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const EDITOR_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TEST_TIMEOUT_MS = 60_000;

function chromiumPath(): string | null {
  const configured = process.env["OPENCUT_CHROMIUM_PATH"];
  if (configured !== undefined && configured !== "")
    return existsSync(configured) ? configured : null;
  try {
    const bundled = chromium.executablePath();
    return existsSync(bundled) ? bundled : null;
  } catch {
    return null;
  }
}

const browserPath = chromiumPath();

/** Colors sampled from the blended picture, by name. */
type Samples = Record<string, [number, number, number, number]>;

/**
 * Runs one Transition in the page: A is red on top and green below, B is blue. Returns
 * the colors at the named points (x, y as fractions of the size) and whether WebGL ran.
 */
async function blendInPage(
  page: Page,
  input: {
    xfade: string;
    ffmpegProgress: number;
    alpha?: boolean;
    points: Record<string, [number, number]>;
  },
): Promise<{ blended: boolean; samples: Samples }> {
  return page.evaluate(async ({ xfade, ffmpegProgress, alpha, points }) => {
    const drawing = (
      window as unknown as {
        openCutTransitions?: {
          surface(
            slot: 0 | 1,
            width: number,
            height: number,
          ): { context: CanvasRenderingContext2D; image: unknown };
          blend(input: Record<string, unknown>): unknown;
        };
      }
    ).openCutTransitions;
    if (drawing === undefined) throw new Error("No transition drawing");
    const width = 64;
    const height = 36;
    const a = drawing.surface(0, width, height);
    a.context.clearRect(0, 0, width, height);
    if (!alpha) {
      a.context.fillStyle = "#ff0000";
      a.context.fillRect(0, 0, width, height / 2);
      a.context.fillStyle = "#00ff00";
      a.context.fillRect(0, height / 2, width, height / 2);
    }
    const b = drawing.surface(1, width, height);
    b.context.clearRect(0, 0, width, height);
    b.context.fillStyle = "#0000ff";
    b.context.fillRect(0, 0, width, height);
    const result = drawing.blend({
      xfade,
      ffmpegProgress,
      from: a.image,
      to: b.image,
      width,
      height,
      alpha: alpha === true,
    });
    if (result === null) return { blended: false, samples: {} };
    const target = new OffscreenCanvas(width, height).getContext("2d");
    if (target === null) throw new Error("No 2D canvas");
    target.drawImage(result as CanvasImageSource, 0, 0);
    const pixels = target.getImageData(0, 0, width, height).data;
    const samples: Record<string, number[]> = {};
    for (const [name, [fx, fy]] of Object.entries(points)) {
      const offset = (Math.floor(fy * height) * width + Math.floor(fx * width)) * 4;
      samples[name] = Array.from(pixels.slice(offset, offset + 4));
    }
    return { blended: true, samples: samples as Samples };
  }, input);
}

describe.skipIf(browserPath === null)("Transitions in a real browser", () => {
  let vite: ViteDevServer;
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    vite = await createServer({
      root: EDITOR_ROOT,
      configFile: false,
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, hmr: false },
    });
    await vite.listen();
    const address = vite.httpServer?.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    browser = await chromium.launch({
      ...(browserPath === null ? {} : { executablePath: browserPath }),
      args: ["--no-sandbox"],
    });
    page = await browser.newPage();
    // Any page of the editor's origin will do; the module is imported from it.
    await page.goto(`http://127.0.0.1:${String(port)}/src/preview/preview-environment.ts`);
    // A module script, so Vite resolves and transforms the editor's imports.
    await page.addScriptTag({
      type: "module",
      content: [
        'import { browserPreviewEnvironment } from "/src/preview/preview-environment.ts";',
        'import { thumbnailPixels } from "/src/test-support/thumbnail-page.ts";',
        "window.openCutTransitions = browserPreviewEnvironment().transitions;",
        "window.openCutThumbnail = thumbnailPixels;",
      ].join("\n"),
    });
    await page.waitForFunction(() => "openCutTransitions" in window);
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    await browser?.close();
    await vite?.close();
  });

  const RED = [255, 0, 0, 255];
  const GREEN = [0, 255, 0, 255];
  const BLUE = [0, 0, 255, 255];

  it(
    "wipes left with the outgoing picture on the left, the right way up",
    async () => {
      const { blended, samples } = await blendInPage(page, {
        xfade: "wipeleft",
        ffmpegProgress: 0.75,
        points: { topLeft: [0.1, 0.1], bottomLeft: [0.1, 0.9], right: [0.9, 0.5] },
      });
      expect(blended).toBe(true);
      expect(samples).toEqual({ topLeft: RED, bottomLeft: GREEN, right: BLUE });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "wipes up from the bottom",
    async () => {
      const { samples } = await blendInPage(page, {
        xfade: "wipeup",
        ffmpegProgress: 0.5,
        points: { top: [0.5, 0.1], bottom: [0.5, 0.9] },
      });
      expect(samples).toEqual({ top: RED, bottom: BLUE });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "mixes a fade as FFmpeg does, truncating to whole values",
    async () => {
      const { samples } = await blendInPage(page, {
        xfade: "fade",
        ffmpegProgress: 0.5,
        points: { top: [0.5, 0.1] },
      });
      // 255 * 0.5 = 127.5, stored as 127.
      expect(samples).toEqual({ top: [127, 0, 127, 255] });
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "runs the transitions that use FFmpeg's random numbers",
    async () => {
      const { blended, samples } = await blendInPage(page, {
        xfade: "dissolve",
        ffmpegProgress: 0.5,
        points: Object.fromEntries(
          Array.from({ length: 16 }, (_, i) => [`p${String(i)}`, [(i % 4) / 4 + 0.1, 0.1]]),
        ),
      });
      expect(blended).toBe(true);
      for (const color of Object.values(samples)) expect([RED, BLUE]).toContainEqual(color);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "keeps transparency above the bottom Track",
    async () => {
      // A transparent outgoing side fading to blue: alpha follows the fade.
      const { samples } = await blendInPage(page, {
        xfade: "fade",
        ffmpegProgress: 0.25,
        alpha: true,
        points: { middle: [0.5, 0.5] },
      });
      const alpha = samples["middle"]?.[3] ?? 0;
      expect(alpha).toBeGreaterThan(180);
      expect(alpha).toBeLessThan(200);
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "draws picker thumbnails with the transitions themselves",
    async () => {
      const result = await page.evaluate(() => {
        const draw = (
          window as unknown as {
            openCutThumbnail: (kind: string, progress: number) => number[];
          }
        ).openCutThumbnail;
        const sum = (pixels: number[]) => pixels.reduce((total, value) => total + value, 0);
        const differ = (a: number[], b: number[]) =>
          a.reduce((count, value, index) => count + (value === b[index] ? 0 : 1), 0);
        const start = draw("wipe_left", 0);
        const middle = draw("wipe_left", 0.5);
        const end = draw("wipe_left", 1);
        const circle = draw("circle_open", 0.5);
        return {
          drawn: sum(middle) > 0,
          startToMiddle: differ(start, middle),
          middleToEnd: differ(middle, end),
          wipeToCircle: differ(middle, circle),
          // Wipe left at half way: the left half shows the start picture.
          leftIsStart: differ(start.slice(0, 4 * 20), middle.slice(0, 4 * 20)) === 0,
        };
      });
      expect(result.drawn).toBe(true);
      expect(result.startToMiddle).toBeGreaterThan(1000);
      expect(result.middleToEnd).toBeGreaterThan(1000);
      expect(result.wipeToCircle).toBeGreaterThan(1000);
      expect(result.leftIsStart).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );
});
