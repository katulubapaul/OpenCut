import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createCanvas, GlobalFonts, loadImage, type Image } from "@napi-rs/canvas";
import { fontRegistrations } from "@opencut/fonts";
import { FONT_FILES_DIR } from "@opencut/fonts/node";
import {
  resolveMediaInputPath,
  type MediaPathPolicy,
  type MediaProcessAdapters,
} from "@opencut/media-process";
import {
  clipMotionAt,
  drawComposition,
  type AnnotationLayer,
  PREVIEW_CANVAS_SIZES,
  type Canvas2DLike,
  type MediaLayer,
  type PreviewComposition,
  type TextLayer,
} from "@opencut/preview-engine";
import type { DrawnNode, RenderGraph } from "@opencut/render-graph";
import { annotationProgress, annotationSettings, cardStateAt } from "@opencut/contracts";

import { RENDER_ERROR_CODES, RenderJobError } from "./errors.js";

/*
 * Draws the overlays of a render graph (its drawn nodes) the way the Preview draws them
 * (Requirements 9.2 to 9.4): the same compositor, text renderer, motion evaluator, and
 * font files, on @napi-rs/canvas instead of the browser's canvas.
 *
 * Each overlay becomes one file in the job's scratch folder:
 * - when every frame is the same (no animation), one PNG, which FFmpeg loops;
 * - otherwise a lossless FFV1 video of the whole canvas with alpha. Frames are piped to
 *   FFmpeg as raw RGBA, following its standard input's backpressure, and a frame whose
 *   motion state equals the previous one is sent again without drawing it.
 */

export interface DrawnOverlay {
  readonly path: string;
  readonly still: boolean;
}

let fontsRegistered = false;

/** Registers the Bundled Fonts with the canvas once, under the Preview's family names. */
export function registerBundledFonts(): void {
  if (fontsRegistered) return;
  for (const { file, family } of fontRegistrations()) {
    GlobalFonts.registerFromPath(join(FONT_FILES_DIR, file), family);
  }
  fontsRegistered = true;
}

/** Timeline time of frame `k` of a drawn node. */
export function drawnFrameTimeUs(node: DrawnNode, fps: number, k: number): number {
  return Math.round(((node.firstFrame + k) * 1_000_000) / fps);
}

/** The layer the Preview would draw for the node's Clip at `timeUs`. */
export function drawnLayerAt(
  node: DrawnNode,
  timeUs: number,
  image: Image | null,
): MediaLayer | TextLayer | AnnotationLayer | null {
  const { clip } = node;
  if (node.kind === "annotation") {
    const content = clip.generatedContent;
    if (content?.type !== "annotation") return null;
    return {
      trackId: "overlay",
      clipId: clip.id,
      index: 0,
      kind: "annotation",
      annotation: annotationSettings(content),
      progress: annotationProgress(content.shape, timeUs - clip.timelineStartUs),
      opacity: clipMotionAt(clip, timeUs)?.opacity ?? clip.opacity ?? 1,
      ...(content.card === undefined
        ? {}
        : {
            cardState: cardStateAt(
              content.card,
              timeUs - clip.timelineStartUs,
              clip.timelineDurationUs,
            ),
          }),
    };
  }
  const base = { trackId: "overlay", clipId: clip.id, index: 0, transform: clip.transform };
  if (node.kind === "text") {
    const content = clip.generatedContent;
    if (content?.type !== "text" || content.textStyle === undefined) return null;
    return {
      ...base,
      kind: "text",
      text: content.text,
      style: content.style,
      textStyle: content.textStyle,
      motion: clipMotionAt(clip, timeUs, true),
    };
  }
  if (image === null) return null;
  return {
    ...base,
    kind: "image",
    assetId: clip.assetId ?? "overlay",
    sourceTimeUs: 0,
    speed: 1,
    available: true,
    motion: clipMotionAt(clip, timeUs),
    // Colour correction is applied by FFmpeg to the drawn overlay (its placed layer), so
    // it is not drawn here as well.
    color: null,
    // Applied by FFmpeg to the drawn overlay, as colour correction is.
    chromaKey: null,
  };
}

export interface DrawOverlaysOptions {
  readonly workDirectory: string;
  readonly policy: MediaPathPolicy;
  readonly media: Pick<MediaProcessAdapters, "ffmpeg">;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  /** Called after each overlay with the share done (0..1). */
  readonly onProgress?: (share: number) => void;
}

/** Draws every drawn node of `graph`; resolves to the file of each, by node id. */
export async function drawOverlays(
  graph: RenderGraph,
  options: DrawOverlaysOptions,
): Promise<Map<string, DrawnOverlay>> {
  const nodes = graph.nodes.filter((node): node is DrawnNode => node.type === "drawn");
  const drawn = new Map<string, DrawnOverlay>();
  if (nodes.length === 0) return drawn;
  registerBundledFonts();
  for (const [index, node] of nodes.entries()) {
    drawn.set(node.id, await drawOverlay(graph, node, index, options));
    options.onProgress?.((index + 1) / nodes.length);
  }
  return drawn;
}

async function drawOverlay(
  graph: RenderGraph,
  node: DrawnNode,
  index: number,
  options: DrawOverlaysOptions,
): Promise<DrawnOverlay> {
  const { width, height, fps } = graph.preset;
  // Overlays are laid out on the Preview's canvas (sizes in its pixels) and scaled to the
  // export size, as the Preview scales them to its quality.
  const layout = PREVIEW_CANVAS_SIZES[graph.preset.aspectRatio];
  const scale = width / layout.width;
  let image: Image | null = null;
  if (node.kind === "image") {
    if (node.imageUri === null) throw new RenderJobError(RENDER_ERROR_CODES.invalidJob);
    // The worker reads the picture itself, so it goes through the same path policy as
    // FFmpeg's inputs.
    const path = await resolveMediaInputPath(options.policy, fileURLToPath(node.imageUri));
    try {
      image = await loadImage(await readFile(path));
    } catch {
      throw new RenderJobError(RENDER_ERROR_CODES.overlayFailed);
    }
  }

  const canvas = createCanvas(width, height);
  const context = canvas.getContext("2d");
  const frameFor = () =>
    image === null ? undefined : { image, width: image.width, height: image.height };
  const draw = (timeUs: number): Buffer => {
    const layer = drawnLayerAt(node, timeUs, image);
    const composition: PreviewComposition = {
      variantId: graph.variantId,
      timeUs,
      durationUs: graph.durationUs,
      canvas: layout,
      layers: layer === null ? [] : [layer],
      audio: [],
    };
    drawComposition(context as unknown as Canvas2DLike, composition, {
      scale,
      background: "transparent",
      frameFor,
    });
    const pixels = context.getImageData(0, 0, width, height).data;
    return Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  };
  /**
   * What decides a frame's pixels: the motion state (text and picture are fixed), or an
   * annotation's progress, opacity and (for a card) countdown and answer.
   */
  const keyAt = (k: number) => {
    const layer = drawnLayerAt(node, drawnFrameTimeUs(node, fps, k), image);
    return JSON.stringify(
      layer?.kind === "annotation"
        ? [layer.progress, layer.opacity, layer.cardState ?? null]
        : layer === null
          ? null
          : layer.motion,
    );
  };

  const keys = Array.from({ length: node.frameCount }, (_, k) => keyAt(k));
  if (keys.every((key) => key === keys[0])) {
    draw(drawnFrameTimeUs(node, fps, 0));
    const path = join(options.workDirectory, `overlay-${String(index)}.png`);
    await writeFile(path, await canvas.encode("png"));
    return { path, still: true };
  }

  const path = join(options.workDirectory, `overlay-${String(index)}.mkv`);
  async function* frames(): AsyncGenerator<Uint8Array> {
    let previousKey: string | null = null;
    let previous: Buffer | null = null;
    for (let k = 0; k < node.frameCount; k += 1) {
      if (options.signal?.aborted === true) return;
      const key = keys[k] ?? null;
      if (previous === null || key !== previousKey) {
        // A copy: the canvas's pixel buffer is reused for the next frame.
        previous = Buffer.from(draw(drawnFrameTimeUs(node, fps, k)));
        previousKey = key;
      }
      yield previous;
    }
  }
  await options.media.ffmpeg({
    policy: options.policy,
    rawVideoInput: { width, height, fps, frames: frames() },
    inputs: [],
    outputs: [{ path, options: ["-c:v", "ffv1", "-level", "3", "-pix_fmt", "bgra"] }],
    overwrite: true,
    limits: { timeoutMs: options.timeoutMs },
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  return { path, still: false };
}
