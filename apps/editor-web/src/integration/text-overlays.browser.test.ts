/*
 * Text Overlays in a real browser (Requirements 5.1, 9.2): the Preview loads the Bundled
 * Fonts from the Local Service's font route and draws Text Overlays with them.
 *
 * Vite serves the editor, and a small middleware stands in for `GET /api/fonts/:file` with
 * the same files. Skipped unless Chromium is available.
 */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { fontFilePath } from "@opencut/fonts/node";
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

describe.skipIf(browserPath === null)("Text Overlays in a real browser", () => {
  let vite: ViteDevServer;
  let browser: Browser;
  let page: Page;
  const fontRequests: string[] = [];

  beforeAll(async () => {
    vite = await createServer({
      root: EDITOR_ROOT,
      configFile: false,
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, hmr: false },
      plugins: [
        {
          name: "font-route",
          configureServer(server) {
            server.middlewares.use((request, response, next) => {
              const match = /^\/api\/fonts\/([^/?]+)$/.exec(request.url ?? "");
              if (match === null) return next();
              const file = decodeURIComponent(match[1] ?? "");
              fontRequests.push(file);
              const path = fontFilePath(file);
              if (path === null) {
                response.statusCode = 404;
                response.end();
                return;
              }
              void readFile(path).then((bytes) => {
                response.setHeader("Content-Type", "font/ttf");
                response.end(bytes);
              });
            });
          },
        },
      ],
    });
    await vite.listen();
    const address = vite.httpServer?.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    browser = await chromium.launch({
      ...(browserPath === null ? {} : { executablePath: browserPath }),
      args: ["--no-sandbox"],
    });
    page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${String(port)}/src/preview/preview-environment.ts`);
    await page.addScriptTag({
      type: "module",
      content: [
        'import { textPage } from "/src/test-support/text-page.ts";',
        "window.openCutText = textPage;",
      ].join("\n"),
    });
    await page.waitForFunction(() => "openCutText" in window);
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    await browser?.close();
    await vite?.close();
  });

  it(
    "loads every Bundled Font and draws Text Overlays with it",
    async () => {
      const result = await page.evaluate(async () => {
        const api = (window as unknown as { openCutText: Record<string, unknown> }).openCutText as {
          environment: { loadFonts?: () => Promise<void> };
          drawTextOverlay: (context: unknown, frame: unknown) => { width: number };
          DEFAULT_TEXT_STYLE: Record<string, unknown>;
          fontRegistrations: () => { family: string }[];
        };
        await api.environment.loadFonts?.();
        const families = api.fontRegistrations().map(({ family }) => family);
        const ready = families.filter((family) => document.fonts.check(`400 40px "${family}"`));
        const motion = {
          x: 0,
          y: 0,
          scale: 1,
          rotationDeg: 0,
          opacity: 1,
          blurPx: 0,
          glow: 0,
          reveal: { kind: "none" },
        };
        const widthWith = (fontId: string) => {
          const canvas = new OffscreenCanvas(960, 540);
          const context = canvas.getContext("2d");
          if (context === null) throw new Error("No 2D canvas");
          return api.drawTextOverlay(context, {
            text: "Hello Fractions",
            style: { ...api.DEFAULT_TEXT_STYLE, fontId, fontSizePx: 72 },
            motion,
            canvas: { width: 960, height: 540 },
          }).width;
        };
        return {
          families,
          ready,
          inter: widthWith("inter"),
          bebas: widthWith("bebas_neue"),
          mono: widthWith("jetbrains_mono"),
        };
      });
      expect(result.ready).toEqual(result.families);
      expect(fontRequests.length).toBe(result.families.length);
      // Different faces lay the same text out at different widths: the fonts are in use.
      expect(result.bebas).toBeLessThan(result.inter * 0.8);
      expect(result.mono).toBeGreaterThan(result.inter);
    },
    TEST_TIMEOUT_MS,
  );
});
