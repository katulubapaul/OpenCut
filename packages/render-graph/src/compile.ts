import type { ClipV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { compositionTrackOrder, DEFAULT_CAPTION_STYLE, placeLayer } from "@opencut/preview-engine";

import type { CaptionStyleV1 } from "./contract-types.js";
import {
  RENDER_GRAPH_ISSUE_CODES as CODES,
  RenderGraphError,
  type RenderGraphIssue,
} from "./errors.js";
import type {
  AudioNode,
  CanvasNode,
  EncodeNode,
  MixNode,
  RenderGraph,
  RenderNode,
  TextItem,
} from "./graph.js";
import { EXPORT_PRESETS, type ExportPreset, type ExportPresetId } from "./presets.js";
import { validateRenderGraph } from "./validate.js";

/*
 * Compiles one Project revision and variant into a render graph (Requirements 2.3, 3.5,
 * 6.2, 8.2). It follows Preview's composition rules exactly, so the export shows what
 * the Creator saw:
 * - Layers are drawn in Track order (ascending order, then Track ID), Clips by start
 *   time then ID; later layers cover earlier ones. Text keeps its place in that order.
 * - A visual Clip is cropped, contained in the canvas, scaled, rotated, and offset with
 *   the compositor's own placement function.
 * - Video and audio Clips with a positive gain are heard when the asset has sound.
 * - Captions, titles, and emphasis use Preview's default styles; chapter markers are
 *   Timeline metadata and are not drawn.
 * Every Clip that uses a missing, unavailable, or unusable asset is reported, so the
 * Creator can fix them all at once instead of one failed render at a time.
 */

export interface CompileRenderGraphOptions {
  readonly variantId?: string;
  readonly preset: ExportPresetId | ExportPreset;
  /** Absolute path of the MP4 to write; must be inside `renderRoot`. */
  readonly outputPath: string;
  readonly renderRoot: string;
}

/** Playback speeds the encoder pipeline supports (Timeline duration / source duration). */
export const MIN_SPEED = 0.5;
export const MAX_SPEED = 2;

const EMPHASIS_STYLE: CaptionStyleV1 = {
  ...DEFAULT_CAPTION_STYLE,
  color: "#111111",
  backgroundColor: "rgba(255, 213, 0, 0.9)",
};

function clipOrder(clips: readonly ClipV1[]): ClipV1[] {
  return [...clips].sort(
    (a, b) => a.timelineStartUs - b.timelineStartUs || a.id.localeCompare(b.id),
  );
}

const round2 = (value: number) => Math.round(value * 100) / 100;

export function compileRenderGraph(
  snapshot: ProjectSnapshotV1,
  options: CompileRenderGraphOptions,
): RenderGraph {
  const preset =
    typeof options.preset === "string" ? EXPORT_PRESETS[options.preset] : options.preset;
  const variantId = options.variantId ?? snapshot.activeVariantId;
  const variant = snapshot.variants[variantId];
  if (variant === undefined) {
    throw new RenderGraphError([
      { code: CODES.variantMissing, message: "The version to export does not exist." },
    ]);
  }
  const issues: RenderGraphIssue[] = [];
  if (variant.aspectRatio !== preset.aspectRatio) {
    issues.push({
      code: CODES.aspectMismatch,
      message: `The ${preset.name} preset makes ${preset.aspectRatio} videos, but this version is ${variant.aspectRatio}. Export a ${preset.aspectRatio} version or change its canvas.`,
    });
  }
  if (variant.durationUs <= 0) {
    issues.push({
      code: CODES.emptyTimeline,
      message: "The timeline is empty, so there is nothing to export.",
    });
  }

  const canvas = { width: preset.width, height: preset.height };
  const nodes: RenderNode[] = [];
  const canvasNode: CanvasNode = {
    id: "canvas",
    type: "canvas",
    width: preset.width,
    height: preset.height,
    fps: preset.fps,
    durationUs: variant.durationUs,
    color: "black",
  };
  nodes.push(canvasNode);
  let video = canvasNode.id;
  let pendingText: TextItem[] = [];
  let textBatch = 0;
  const audio: AudioNode[] = [];

  const flushText = () => {
    if (pendingText.length === 0) return;
    const id = `text:${String(textBatch)}`;
    textBatch += 1;
    nodes.push({ id, type: "text", base: video, items: pendingText });
    video = id;
    pendingText = [];
  };

  for (const track of compositionTrackOrder(variant.tracks)) {
    for (const clip of clipOrder(track.clips)) {
      const startUs = clip.timelineStartUs;
      const endUs = clip.timelineStartUs + clip.timelineDurationUs;
      if (clip.assetId === null) {
        const content = clip.generatedContent;
        if (content?.type === "caption" || content?.type === "text") {
          pendingText.push({
            clipId: clip.id,
            kind: content.type,
            text: content.text,
            style: content.style,
            bold: false,
            transform: clip.transform,
            startUs,
            endUs,
          });
        } else if (content?.type === "emphasis") {
          pendingText.push({
            clipId: clip.id,
            kind: "emphasis",
            text: content.label,
            style: EMPHASIS_STYLE,
            bold: true,
            transform: clip.transform,
            startUs,
            endUs,
          });
        }
        continue;
      }

      const asset = snapshot.assets[clip.assetId];
      if (asset === undefined) {
        issues.push({
          code: CODES.assetMissing,
          clipId: clip.id,
          message: `A clip at ${seconds(startUs)} uses media that is not in the project. Remove the clip or import the file again.`,
        });
        continue;
      }
      if (asset.availability !== "available") {
        issues.push({
          code: CODES.assetUnavailable,
          clipId: clip.id,
          message: `A clip at ${seconds(startUs)} uses ${fileName(asset.sourceUri)}, which is ${asset.availability === "missing" ? "missing. Relink the file" : "not supported. Replace the clip"} before exporting.`,
        });
        continue;
      }
      const visual = track.kind !== "audio" && (asset.kind === "video" || asset.kind === "image");
      const audible =
        clip.gain !== null &&
        clip.gain > 0 &&
        asset.kind !== "image" &&
        asset.probe.streams.some((stream) => stream.kind === "audio");
      if (!visual && !audible) continue;

      const picture = asset.probe.streams.find(
        (stream) => stream.kind === "video" && stream.width !== null && stream.height !== null,
      );
      if (visual && picture === undefined) {
        issues.push({
          code: CODES.assetUnsupported,
          clipId: clip.id,
          message: `${fileName(asset.sourceUri)} has no picture OpenCut can read, so its clip at ${seconds(startUs)} cannot be exported.`,
        });
        continue;
      }
      const speed = clip.timelineDurationUs / clip.sourceDurationUs;
      if (asset.kind !== "image" && (speed < MIN_SPEED || speed > MAX_SPEED)) {
        issues.push({
          code: CODES.speedUnsupported,
          clipId: clip.id,
          message: `The clip at ${seconds(startUs)} plays at a speed exports do not support yet (between 0.5x and 2x).`,
        });
        continue;
      }

      const sourceId = `source:${clip.id}`;
      const trimId = `trim:${clip.id}`;
      nodes.push({
        id: sourceId,
        type: "source",
        clipId: clip.id,
        assetId: asset.id,
        uri: asset.sourceUri,
        mediaKind: asset.kind === "image" ? "image" : asset.kind === "audio" ? "audio" : "video",
        sourceWidth: picture?.width ?? null,
        sourceHeight: picture?.height ?? null,
        hasAudio: audible,
      });
      nodes.push({
        id: trimId,
        type: "trim",
        input: sourceId,
        sourceStartUs: clip.sourceStartUs,
        sourceDurationUs: clip.sourceDurationUs,
        timelineDurationUs: clip.timelineDurationUs,
      });

      if (visual && picture?.width != null && picture.height != null) {
        const placement = placeLayer(picture.width, picture.height, canvas, clip.transform);
        if (placement !== null) {
          flushText();
          const placeId = `place:${clip.id}`;
          const cropX = Math.min(Math.max(Math.floor(placement.sx), 0), picture.width - 1);
          const cropY = Math.min(Math.max(Math.floor(placement.sy), 0), picture.height - 1);
          nodes.push({
            id: placeId,
            type: "place",
            input: trimId,
            crop: {
              x: cropX,
              y: cropY,
              width: Math.max(1, Math.min(Math.round(placement.sw), picture.width - cropX)),
              height: Math.max(1, Math.min(Math.round(placement.sh), picture.height - cropY)),
            },
            width: Math.max(1, Math.round(placement.width)),
            height: Math.max(1, Math.round(placement.height)),
            centerX: round2(placement.centerX),
            centerY: round2(placement.centerY),
            rotationDeg: clip.transform?.rotationDeg ?? 0,
          });
          const overlayId = `overlay:${clip.id}`;
          nodes.push({
            id: overlayId,
            type: "overlay",
            base: video,
            layer: placeId,
            startUs,
            endUs,
          });
          video = overlayId;
        }
      }
      if (audible && clip.gain !== null) {
        const node: AudioNode = {
          id: `audio:${clip.id}`,
          type: "audio",
          input: trimId,
          gain: clip.gain,
          delayUs: startUs,
        };
        nodes.push(node);
        audio.push(node);
      }
    }
  }
  flushText();

  const mix: MixNode = {
    id: "mix",
    type: "mix",
    inputs: audio.map((node) => node.id),
    durationUs: variant.durationUs,
  };
  const encode: EncodeNode = {
    id: "encode",
    type: "encode",
    video,
    audio: mix.id,
    preset,
    outputPath: options.outputPath,
  };
  nodes.push(mix, encode);
  const graph: RenderGraph = {
    projectId: snapshot.projectId,
    revision: snapshot.revision,
    variantId,
    durationUs: variant.durationUs,
    preset,
    nodes,
    outputNodeId: encode.id,
  };
  issues.push(...validateRenderGraph(graph, { renderRoot: options.renderRoot }));
  if (issues.length > 0) throw new RenderGraphError(issues);
  return graph;
}

function seconds(us: number): string {
  const total = us / 1_000_000;
  const minutes = Math.floor(total / 60);
  const rest = total - minutes * 60;
  return `${String(minutes).padStart(2, "0")}:${rest.toFixed(3).padStart(6, "0")}`;
}

function fileName(uri: string): string {
  const last = uri.split(/[\\/]/).pop() ?? uri;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}
