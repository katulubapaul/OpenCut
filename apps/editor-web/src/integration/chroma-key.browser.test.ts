/*
 * Green screen in a real browser: the Preview's SVG filters (createKeyFilters) give the
 * colours and alpha of the formulas in chroma-key.ts, which the export's lookup tables are
 * made from. Colours across the whole cube, including the soft edge, are drawn through the
 * filter on a canvas and read back.
 *
 * Skipped unless Chromium is available (OPENCUT_CHROMIUM_PATH, or Playwright's Chromium).
 */
import { existsSync } from "node:fs";

import {
  applyChromaKey,
  chromaKeyCoefficients,
  DEFAULT_CHROMA_KEY,
  type ChromaKeySettings,
} from "@opencut/contracts";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createKeyFilters } from "../preview/preview-environment.js";

function chromiumPath(): string | null {
  const configured = process.env["OPENCUT_CHROMIUM_PATH"];
  if (configured !== undefined && configured !== "") {
    return existsSync(configured) ? configured : null;
  }
  try {
    const bundled = chromium.executablePath();
    return existsSync(bundled) ? bundled : null;
  } catch {
    return null;
  }
}

const browserPath = chromiumPath();

/** Just enough of a DOM for createKeyFilters, writing its elements as markup. */
class MarkupElement {
  public readonly attributes = new Map<string, string>();
  public readonly children: MarkupElement[] = [];
  public readonly style: Record<string, string> = {};
  public constructor(public readonly name: string) {}
  public set id(value: string) {
    this.attributes.set("id", value);
  }
  public setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }
  public appendChild(child: MarkupElement): void {
    this.children.push(child);
  }
  public replaceChildren(): void {
    this.children.length = 0;
  }
  public toString(): string {
    const attributes = [...this.attributes].map(([name, value]) => ` ${name}="${value}"`).join("");
    return `<${this.name}${attributes}>${this.children.join("")}</${this.name}>`;
  }
}

/** The filter's markup, made by the Preview's own code. */
function filterMarkup(key: ChromaKeySettings): { svg: string; filter: string } {
  const body = new MarkupElement("body");
  const scope = {
    document: { body, createElementNS: (_ns: string, name: string) => new MarkupElement(name) },
  } as unknown as Window & typeof globalThis;
  const filter = createKeyFilters(scope)(chromaKeyCoefficients(key));
  if (filter === null) throw new Error("No filter");
  return { svg: body.children.join(""), filter };
}

/** 16 levels per channel: 4096 colours, one pixel each. */
const LEVELS = [0, 17, 34, 51, 68, 85, 102, 119, 136, 153, 170, 187, 204, 221, 238, 255];

describe.skipIf(browserPath === null)("green screen in the browser", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({
      ...(browserPath === null ? {} : { executablePath: browserPath }),
      args: ["--no-sandbox"],
    });
  });
  afterAll(async () => {
    await browser.close();
  });

  for (const [name, key] of [
    ["the default green", DEFAULT_CHROMA_KEY],
    [
      "blue, hard edge, no spill removal",
      { color: "#1f4fe0", similarity: 30, softness: 0, spill: 0 },
    ],
    [
      "green, soft, all spill removed",
      { color: "#3ad14a", similarity: 70, softness: 100, spill: 100 },
    ],
  ] as const) {
    it(`draws ${name} as the formulas say`, async () => {
      const { svg, filter } = filterMarkup(key);
      const page = await browser.newPage();
      await page.setContent(
        `<!doctype html><body>${svg}<canvas width="64" height="64"></canvas></body>`,
      );
      const pixels = await page.evaluate(
        ({ filter: value, levels }) => {
          const source = document.createElement("canvas");
          source.width = 64;
          source.height = 64;
          const sourceContext = source.getContext("2d")!;
          const image = sourceContext.createImageData(64, 64);
          let i = 0;
          for (const b of levels) {
            for (const g of levels) {
              for (const r of levels) {
                image.data.set([r, g, b, 255], i * 4);
                i += 1;
              }
            }
          }
          sourceContext.putImageData(image, 0, 0);
          const canvas = document.querySelector("canvas")!;
          const context = canvas.getContext("2d")!;
          context.filter = value;
          context.drawImage(source, 0, 0);
          // Unpremultiplied values, as the export's file has them.
          return Array.from(context.getImageData(0, 0, 64, 64).data);
        },
        { filter, levels: LEVELS },
      );
      await page.close();

      const coefficients = chromaKeyCoefficients(key);
      let worstAlpha = 0;
      let worstColor = 0;
      let i = 0;
      for (const b of LEVELS) {
        for (const g of LEVELS) {
          for (const r of LEVELS) {
            const expected = applyChromaKey(coefficients, [r / 255, g / 255, b / 255]);
            const alpha = pixels[i * 4 + 3]! / 255;
            worstAlpha = Math.max(worstAlpha, Math.abs(alpha - expected.alpha));
            // Colour matters where the pixel shows. (Canvases keep colour multiplied by
            // alpha, so a faint pixel's colour is read back less precisely.)
            if (expected.alpha >= 0.5) {
              for (let channel = 0; channel < 3; channel += 1) {
                const error = Math.abs(pixels[i * 4 + channel]! / 255 - expected.rgb[channel]!);
                worstColor = Math.max(worstColor, error);
              }
            }
            i += 1;
          }
        }
      }
      // Within 3 of 255: 8-bit steps between the filter's stages.
      expect(worstAlpha * 255).toBeLessThan(3);
      expect(worstColor * 255).toBeLessThan(3);
    });
  }
});
