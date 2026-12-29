import type {
  AspectRatio,
  CaptionStyle,
  ClipV1,
  ProjectSnapshotV1,
  SourceAssetV1,
  TrackV1,
  VisualTransform,
} from "./contract-types.js";

/*
 * What the Preview shows at one Timeline time. Pure and deterministic, so Preview,
 * tests, and (later) render-graph checks agree on the same model.
 *
 * Rules:
 * - A Clip is active at `t` when `timelineStartUs <= t < timelineStartUs + duration`
 *   (half-open), so adjacent Clips never both show.
 * - Layers are drawn in Track order: ascending `order`, then Track ID. Within a Track,
 *   Clips are drawn by start time, then Clip ID. Later layers cover earlier ones.
 * - Source time maps linearly from Timeline time and is rounded down to whole µs.
 * - Video and audio Clips with a non-null, positive gain are audible when their asset
 *   has an audio stream. A video Clip on a video Track therefore plays its own sound.
 * - Clips whose asset is missing or unavailable still produce a layer or voice marked
 *   `available: false`, so Preview can draw a placeholder and the rest keeps playing.
 */

export const PREVIEW_CANVAS_SIZES: Readonly<
  Record<AspectRatio, { readonly width: number; readonly height: number }>
> = {
  "16:9": { width: 1920, height: 1080 },
  "9:16": { width: 1080, height: 1920 },
};

export type PreviewQuality = "full" | "half" | "quarter";

export const QUALITY_SCALE: Readonly<Record<PreviewQuality, number>> = {
  full: 1,
  half: 0.5,
  quarter: 0.25,
};

interface LayerBase {
  readonly trackId: string;
  readonly clipId: string;
  /** Draw position: 0 is drawn first (bottom). */
  readonly index: number;
}

export interface MediaLayer extends LayerBase {
  readonly kind: "video" | "image";
  readonly assetId: string;
  readonly sourceTimeUs: number;
  /** Source time per Timeline time: 1 at normal speed, 2 when the Clip plays twice as fast. */
  readonly speed: number;
  readonly transform: VisualTransform | null;
  readonly available: boolean;
}

export interface TextLayer extends LayerBase {
  readonly kind: "caption" | "text" | "emphasis";
  readonly text: string;
  readonly style: CaptionStyle | null;
  readonly transform: VisualTransform | null;
}

export type PreviewLayer = MediaLayer | TextLayer;

export function isMediaLayer(layer: PreviewLayer): layer is MediaLayer {
  return layer.kind === "video" || layer.kind === "image";
}

export interface AudioVoice {
  readonly trackId: string;
  readonly clipId: string;
  readonly assetId: string;
  readonly sourceTimeUs: number;
  /** Source time per Timeline time, as on MediaLayer. */
  readonly speed: number;
  /** Timeline time at which this voice stops. */
  readonly timelineEndUs: number;
  readonly gain: number;
  readonly available: boolean;
}

export interface PreviewComposition {
  readonly variantId: string;
  readonly timeUs: number;
  readonly durationUs: number;
  readonly canvas: { readonly width: number; readonly height: number };
  readonly layers: readonly PreviewLayer[];
  readonly audio: readonly AudioVoice[];
}

export function clipEndUs(clip: ClipV1): number {
  return clip.timelineStartUs + clip.timelineDurationUs;
}

export function isClipActiveAt(clip: ClipV1, timeUs: number): boolean {
  return timeUs >= clip.timelineStartUs && timeUs < clipEndUs(clip);
}

/** Source time shown at Timeline time `timeUs` for an active Clip. */
export function sourceTimeAt(clip: ClipV1, timeUs: number): number {
  const offsetUs = Math.min(Math.max(0, timeUs - clip.timelineStartUs), clip.timelineDurationUs);
  return (
    clip.sourceStartUs + Math.floor((clip.sourceDurationUs * offsetUs) / clip.timelineDurationUs)
  );
}

export function compositionTrackOrder(tracks: readonly TrackV1[]): TrackV1[] {
  return [...tracks].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
}

function clipOrder(clips: readonly ClipV1[]): ClipV1[] {
  return [...clips].sort(
    (a, b) => a.timelineStartUs - b.timelineStartUs || a.id.localeCompare(b.id),
  );
}

function hasAudio(asset: SourceAssetV1): boolean {
  return asset.probe.streams.some((stream) => stream.kind === "audio");
}

/** The composition of the active variant (or `variantId`) at `timeUs`. */
export function composeAt(
  snapshot: ProjectSnapshotV1,
  timeUs: number,
  variantId: string = snapshot.activeVariantId,
): PreviewComposition {
  const variant = snapshot.variants[variantId];
  if (variant === undefined) throw new RangeError(`Unknown variant ${variantId}`);
  const layers: PreviewLayer[] = [];
  const audio: AudioVoice[] = [];

  for (const track of compositionTrackOrder(variant.tracks)) {
    for (const clip of clipOrder(track.clips)) {
      if (!isClipActiveAt(clip, timeUs)) continue;
      const base = { trackId: track.id, clipId: clip.id, index: layers.length };

      if (clip.assetId !== null) {
        const asset = snapshot.assets[clip.assetId];
        const available = asset?.availability === "available";
        const sourceTimeUs = sourceTimeAt(clip, timeUs);
        const speed = clip.sourceDurationUs / clip.timelineDurationUs;
        const visualKind =
          asset?.kind === "image" ? "image" : asset?.kind === "video" ? "video" : null;
        if (track.kind !== "audio" && visualKind !== null) {
          layers.push({
            ...base,
            kind: visualKind,
            assetId: clip.assetId,
            sourceTimeUs,
            speed,
            transform: clip.transform,
            available,
          });
        } else if (track.kind !== "audio" && asset === undefined) {
          // Unknown asset: keep a placeholder so the gap is visible.
          layers.push({
            ...base,
            kind: "video",
            assetId: clip.assetId,
            sourceTimeUs,
            speed,
            transform: clip.transform,
            available: false,
          });
        }
        if (
          clip.gain !== null &&
          clip.gain > 0 &&
          (asset === undefined || (asset.kind !== "image" && hasAudio(asset)))
        ) {
          audio.push({
            trackId: track.id,
            clipId: clip.id,
            assetId: clip.assetId,
            sourceTimeUs,
            speed,
            timelineEndUs: clipEndUs(clip),
            gain: clip.gain,
            available,
          });
        }
        continue;
      }

      const content = clip.generatedContent;
      switch (content?.type) {
        case "caption":
        case "text":
          layers.push({
            ...base,
            kind: content.type,
            text: content.text,
            style: content.style,
            transform: clip.transform,
          });
          break;
        case "emphasis":
          layers.push({
            ...base,
            kind: "emphasis",
            text: content.label,
            style: null,
            transform: clip.transform,
          });
          break;
        case "chapter_marker":
        case undefined:
          // Chapter markers are Timeline metadata and are not drawn.
          break;
      }
    }
  }

  return {
    variantId,
    timeUs,
    durationUs: variant.durationUs,
    canvas: PREVIEW_CANVAS_SIZES[variant.aspectRatio],
    layers,
    audio,
  };
}
