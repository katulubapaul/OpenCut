import type { ProjectSnapshotV1 } from "@opencut/contracts";
import { composeAt, drawComposition, type Canvas2DLike } from "@opencut/preview-engine";

import { browserPreviewEnvironment } from "../preview/preview-environment.js";

/*
 * Runs in the browser for the parity tests: draws Preview frames with the editor's own
 * compositor, WebGL transition drawing, and fonts, and returns their pixels.
 */

export interface ParityFrameRequest {
  readonly snapshot: ProjectSnapshotV1;
  readonly timeUs: number;
}

export interface ParityPage {
  /** Loads the Bundled Fonts as the Preview does (from `/api/fonts`). */
  loadFonts(): Promise<void>;
  /** Loads still images (PNG bytes, base64) as the frames of their assets. */
  loadImages(images: Readonly<Record<string, string>>): Promise<void>;
  /** Draws each request at `width` and returns RGBA pixels, base64, plus simplified counts. */
  draw(
    requests: readonly ParityFrameRequest[],
    width: number,
  ): { pixels: string; simplified: number }[];
}

function toBase64(bytes: Uint8ClampedArray): string {
  let text = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(text);
}

export function createParityPage(): ParityPage {
  const environment = browserPreviewEnvironment();
  const transitions = environment.transitions;
  const frames = new Map<string, ImageBitmap>();
  return {
    async loadFonts() {
      await environment.loadFonts?.();
    },
    async loadImages(images) {
      for (const [assetId, base64] of Object.entries(images)) {
        const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
        frames.set(assetId, await createImageBitmap(new Blob([bytes], { type: "image/png" })));
      }
    },
    draw(requests, width) {
      return requests.map(({ snapshot, timeUs }) => {
        const composition = composeAt(snapshot, timeUs);
        const scale = width / composition.canvas.width;
        const height = Math.round(composition.canvas.height * scale);
        const canvas = new OffscreenCanvas(width, height);
        const context = canvas.getContext("2d");
        if (context === null) throw new Error("No 2D canvas");
        const result = drawComposition(context as unknown as Canvas2DLike, composition, {
          scale,
          ...(transitions === undefined ? {} : { transitions }),
          frameFor: (layer) => {
            const image = frames.get(layer.assetId);
            return image === undefined
              ? undefined
              : { image, width: image.width, height: image.height };
          },
        });
        return {
          pixels: toBase64(context.getImageData(0, 0, width, height).data),
          simplified: result.simplifiedTransitions,
        };
      });
    },
  };
}
