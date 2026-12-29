import { drawFrame, THUMB_HEIGHT, THUMB_WIDTH } from "../ui/transition-thumbnail-draw.js";

/* Runs in the browser for the thumbnail browser test: draws picker thumbnails' pixels. */
export function thumbnailPixels(kind: string, progress: number): number[] {
  const canvas = document.createElement("canvas");
  canvas.width = THUMB_WIDTH;
  canvas.height = THUMB_HEIGHT;
  const context = canvas.getContext("2d");
  if (context === null) throw new Error("No 2D canvas");
  drawFrame(context, kind, progress);
  return Array.from(context.getImageData(0, 0, THUMB_WIDTH, THUMB_HEIGHT).data);
}
