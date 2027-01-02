import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { createCanvas, GlobalFonts } from "@napi-rs/canvas";
import { FONT_FILES_DIR } from "@opencut/fonts/node";

/*
 * Pictures of text for the privacy tests, drawn with the bundled fonts on @napi-rs/canvas
 * (FFmpeg's drawtext filter is missing from some FFmpeg builds).
 */

let registered = false;

export interface TextItem {
  readonly text: string;
  readonly x: number;
  readonly y: number;
  readonly size: number;
  readonly mono?: boolean;
  readonly color?: string;
}

export async function textPicture(
  path: string,
  size: { width: number; height: number },
  background: string,
  items: readonly TextItem[],
): Promise<void> {
  if (!registered) {
    GlobalFonts.registerFromPath(join(FONT_FILES_DIR, "Inter.ttf"), "Test Sans");
    GlobalFonts.registerFromPath(join(FONT_FILES_DIR, "JetBrainsMono.ttf"), "Test Mono");
    registered = true;
  }
  const canvas = createCanvas(size.width, size.height);
  const context = canvas.getContext("2d");
  context.fillStyle = background;
  context.fillRect(0, 0, size.width, size.height);
  context.textBaseline = "top";
  for (const item of items) {
    context.font = `${String(item.size)}px "${item.mono === true ? "Test Mono" : "Test Sans"}"`;
    context.fillStyle = item.color ?? "#ffffff";
    context.fillText(item.text, item.x, item.y);
  }
  await writeFile(path, canvas.toBuffer("image/png"));
}
