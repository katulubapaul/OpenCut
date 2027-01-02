import {
  CANVAS_SIZES,
  zoomViewAt,
  annotationProgress,
  cardStateAt,
  type CardState,
  annotationSettings,
  type AnnotationSettings,
  type ZoomView,
  clipAudioLevelAt,
  duckingGainAt,
  isClipAudible,
  isNeutralColor,
  type ChromaKeySettings,
  speechRanges,
} from "@opencut/contracts";
import { ease, evaluateMotion, type MotionState } from "@opencut/motion";
import { transitionKind } from "@opencut/transitions";

import type {
  CanvasRegion,
  CaptionStyle,
  ColorAdjustmentsV1,
  ClipV1,
  ProjectSnapshotV1,
  SourceAssetV1,
  TextStyleV1,
  TrackV1,
  TransitionV1,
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

/** The Timeline canvas of each aspect ratio (the same table the editor and export use). */
export const PREVIEW_CANVAS_SIZES = CANVAS_SIZES;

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
  /**
   * Position, scale, rotation, opacity, and effects at this time, for overlays with an
   * animation or an opacity (graphic Tracks). Null draws the Clip by its transform alone.
   */
  readonly motion: MotionState | null;
  /** Colour correction, or null for the media's own colours. */
  readonly color: ColorAdjustmentsV1 | null;
  /** Green screen, or null when the backdrop is kept. */
  readonly chromaKey: ChromaKeySettings | null;
}

export interface TextLayer extends LayerBase {
  readonly kind: "caption" | "text" | "emphasis";
  readonly text: string;
  readonly style: CaptionStyle | null;
  readonly transform: VisualTransform | null;
  /**
   * A Text Overlay's style: present for text with a Text Style, which is drawn by the
   * text renderer with `motion`. Captions and plain text have none.
   */
  readonly textStyle: TextStyleV1 | null;
  /** Set when `textStyle` is. */
  readonly motion: MotionState | null;
}

/**
 * A Transition in progress: two layers (or one and the background) blended by an
 * xfade transition. `progress` runs from 0 when it starts to 1 when it ends, eased.
 */
export interface TransitionLayer extends LayerBase {
  readonly kind: "transition";
  readonly transitionId: string;
  /** The FFmpeg xfade transition that draws it. */
  readonly xfade: string;
  readonly progress: number;
  /** Outgoing picture; null when fading in from the background. */
  readonly from: MediaLayer | TextLayer | AnnotationLayer | null;
  /** Incoming picture; null when fading out to the background. */
  readonly to: MediaLayer | TextLayer | AnnotationLayer | null;
  /** What a fade starts from or ends at: black on the bottom Track, transparent above. */
  readonly background: "black" | "transparent";
}

/** Blurs what is below it inside a region of the canvas (a Blur clip). */
export interface BlurLayer extends LayerBase {
  readonly kind: "blur";
  readonly shape: "rectangle" | "ellipse";
  readonly region: CanvasRegion;
  readonly strengthPx: number;
}

/** Enlarges part of what is below it to fill the canvas (a Zoom clip). */
export interface ZoomLayer extends LayerBase {
  readonly kind: "zoom";
  /** The part of the canvas shown now, as fractions of its width and height. */
  readonly view: ZoomView;
}

/** An arrow, box, circle, highlight, spotlight or step badge (an annotation clip). */
export interface AnnotationLayer extends LayerBase {
  readonly kind: "annotation";
  readonly annotation: AnnotationSettings;
  /** How far an arrow has drawn itself, 0 to 1; 1 for other shapes. */
  readonly progress: number;
  /** 0 (invisible) to 1, from the clip's opacity and In and Out animations. */
  readonly opacity: number;
  /** A lesson card's countdown and answer now (see cards.ts). */
  readonly cardState?: CardState;
}

export type PreviewLayer =
  MediaLayer | TextLayer | TransitionLayer | BlurLayer | ZoomLayer | AnnotationLayer;

/** Media layers of a composition, including both sides of Transitions. */
export function mediaLayersOf(composition: Pick<PreviewComposition, "layers">): MediaLayer[] {
  return composition.layers.flatMap((layer) =>
    layer.kind === "transition"
      ? [layer.from, layer.to].filter(
          (side): side is MediaLayer => side !== null && isMediaLayer(side),
        )
      : isMediaLayer(layer)
        ? [layer]
        : [],
  );
}

export function isMediaLayer(layer: { readonly kind: string }): layer is MediaLayer {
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

/**
 * The motion state of `clip` at Timeline time `timeUs`, or null when it has no
 * animation and no opacity (and so is drawn by its transform alone). Text Overlays always
 * have one (`always`). The Preview and export both use this (Requirement 9.4).
 */
export function clipMotionAt(
  clip: Pick<
    ClipV1,
    "timelineStartUs" | "timelineDurationUs" | "transform" | "opacity" | "animation"
  >,
  timeUs: number,
  always = false,
): MotionState | null {
  const animation = clip.animation ?? null;
  if (!always && animation === null && clip.opacity === undefined) return null;
  const transform = clip.transform;
  return evaluateMotion({
    durationUs: clip.timelineDurationUs,
    timeUs: timeUs - clip.timelineStartUs,
    base: {
      x: transform?.x ?? 0,
      y: transform?.y ?? 0,
      scale: transform?.scale ?? 1,
      rotationDeg: transform?.rotationDeg ?? 0,
      opacity: clip.opacity ?? 1,
    },
    animation,
  });
}

/** Source time at Timeline time `timeUs`, continuing past the Clip's ends into its Handles. */
export function sourceTimeThrough(clip: ClipV1, timeUs: number): number {
  return (
    clip.sourceStartUs +
    Math.floor((clip.sourceDurationUs * (timeUs - clip.timelineStartUs)) / clip.timelineDurationUs)
  );
}

/**
 * Eased progress of a Transition at linear progress `linear` (0..1), limited to 0..1 as
 * FFmpeg's xfade limits it: easings that overshoot (back, elastic, bounce) hold at the end.
 */
export function transitionProgress(easing: TransitionV1["easing"], linear: number): number {
  return Math.min(1, Math.max(0, ease(easing, linear)));
}

/**
 * Index, in composition order, of the bottom picture Track: its Transitions fade from and
 * to black, and those of the Tracks above it from and to transparent.
 */
export function bottomPictureTrackIndex(orderedTracks: readonly TrackV1[]): number {
  return orderedTracks.findIndex((track) => track.kind !== "audio");
}

/** The span of Timeline time a Transition covers, with the Clips it joins. */
export interface TransitionWindow {
  readonly transition: TransitionV1;
  readonly startUs: number;
  readonly endUs: number;
  readonly from: ClipV1 | null;
  readonly to: ClipV1 | null;
}

export function transitionWindows(track: TrackV1): TransitionWindow[] {
  const clips = new Map(track.clips.map((clip) => [clip.id, clip]));
  return (track.transitions ?? []).flatMap((transition): TransitionWindow[] => {
    const from = transition.fromClipId === null ? null : (clips.get(transition.fromClipId) ?? null);
    const to = transition.toClipId === null ? null : (clips.get(transition.toClipId) ?? null);
    const d = transition.durationUs;
    if (from !== null && to !== null) {
      return [
        {
          transition,
          from,
          to,
          startUs: to.timelineStartUs - d / 2,
          endUs: to.timelineStartUs + d / 2,
        },
      ];
    }
    if (to !== null)
      return [{ transition, from, to, startUs: to.timelineStartUs, endUs: to.timelineStartUs + d }];
    if (from !== null) {
      const end = clipEndUs(from);
      return [{ transition, from, to, startUs: end - d, endUs: end }];
    }
    return [];
  });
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
  const tracks = compositionTrackOrder(variant.tracks);
  const bottomPictureTrack = bottomPictureTrackIndex(tracks);
  // Music under speech is lowered at the same times as in the export.
  const ducking = variant.ducking;
  const musicTracks = new Set(ducking?.musicTrackIds ?? []);
  const speech = ducking === undefined ? [] : speechRanges(snapshot, variant, ducking);
  const duckFor = (track: TrackV1): number =>
    ducking === undefined || !musicTracks.has(track.id)
      ? 1
      : duckingGainAt(ducking, speech, timeUs);

  const picture = (
    layer: MediaLayer | TextLayer | BlurLayer | ZoomLayer | AnnotationLayer | null,
  ): MediaLayer | TextLayer | AnnotationLayer | null =>
    layer === null || layer.kind === "blur" || layer.kind === "zoom" ? null : layer;

  /** The picture and sound of a Clip at `at`, which may lie in its Handles. */
  const clipParts = (
    track: TrackV1,
    clip: ClipV1,
    at: number,
    index: number,
  ): {
    layer: MediaLayer | TextLayer | BlurLayer | ZoomLayer | AnnotationLayer | null;
    voice: AudioVoice | null;
  } => {
    const base = { trackId: track.id, clipId: clip.id, index };
    if (clip.assetId !== null) {
      const asset = snapshot.assets[clip.assetId];
      const available = asset?.availability === "available";
      const sourceTimeUs = Math.max(0, sourceTimeThrough(clip, at));
      const speed = clip.sourceDurationUs / clip.timelineDurationUs;
      const visualKind =
        asset?.kind === "image" ? "image" : asset?.kind === "video" ? "video" : null;
      let layer: MediaLayer | null = null;
      if (track.kind !== "audio" && visualKind !== null) {
        layer = {
          ...base,
          kind: visualKind,
          assetId: clip.assetId,
          sourceTimeUs,
          speed,
          transform: clip.transform,
          available,
          motion: clipMotionAt(clip, at),
          color: isNeutralColor(clip.color) ? null : (clip.color ?? null),
          chromaKey: clip.chromaKey ?? null,
        };
      } else if (track.kind !== "audio" && asset === undefined) {
        // Unknown asset: keep a placeholder so the gap is visible.
        layer = {
          ...base,
          kind: "video",
          assetId: clip.assetId,
          sourceTimeUs,
          speed,
          transform: clip.transform,
          available: false,
          motion: clipMotionAt(clip, at),
          color: isNeutralColor(clip.color) ? null : (clip.color ?? null),
          chromaKey: clip.chromaKey ?? null,
        };
      }
      // A muted Clip is silent; during a fade it keeps playing at a lower level, so its
      // media is not restarted when the fade ends.
      const audible =
        isClipAudible(clip) && (asset === undefined || (asset.kind !== "image" && hasAudio(asset)));
      const voice: AudioVoice | null = audible
        ? {
            trackId: track.id,
            clipId: clip.id,
            assetId: clip.assetId,
            sourceTimeUs,
            speed,
            timelineEndUs: clipEndUs(clip),
            gain: clipAudioLevelAt(clip, at - clip.timelineStartUs) * duckFor(track),
            available,
          }
        : null;
      return { layer, voice };
    }
    const content = clip.generatedContent;
    switch (content?.type) {
      case "caption":
      case "text":
        return {
          layer: {
            ...base,
            kind: content.type,
            text: content.text,
            style: content.style,
            transform: clip.transform,
            textStyle: content.type === "text" ? (content.textStyle ?? null) : null,
            motion:
              content.type === "text" && content.textStyle !== undefined
                ? clipMotionAt(clip, at, true)
                : null,
          },
          voice: null,
        };
      case "emphasis":
        return {
          layer: {
            ...base,
            kind: "emphasis",
            text: content.label,
            style: null,
            transform: clip.transform,
            textStyle: null,
            motion: null,
          },
          voice: null,
        };
      case "blur":
        return {
          layer: {
            ...base,
            kind: "blur",
            shape: content.shape,
            region: content.region,
            strengthPx: content.strengthPx,
          },
          voice: null,
        };
      case "zoom":
        return {
          layer: {
            ...base,
            kind: "zoom",
            view: zoomViewAt(content, at - clip.timelineStartUs, clip.timelineDurationUs),
          },
          voice: null,
        };
      case "annotation": {
        const annotation = annotationSettings(content);
        return {
          layer: {
            ...base,
            kind: "annotation",
            annotation,
            progress: annotationProgress(content.shape, at - clip.timelineStartUs),
            opacity: clipMotionAt(clip, at)?.opacity ?? clip.opacity ?? 1,
            ...(content.card === undefined
              ? {}
              : {
                  cardState: cardStateAt(
                    content.card,
                    at - clip.timelineStartUs,
                    clip.timelineDurationUs,
                  ),
                }),
          },
          voice: null,
        };
      }
      case "chapter_marker":
      case undefined:
        // Chapter markers are Timeline metadata and are not drawn.
        return { layer: null, voice: null };
    }
  };

  tracks.forEach((track, trackIndex) => {
    const windows = transitionWindows(track).filter(
      (window) => timeUs >= window.startUs && timeUs < window.endUs,
    );
    const inTransition = new Map<string, TransitionWindow>();
    for (const window of windows) {
      if (window.from !== null) inTransition.set(window.from.id, window);
      if (window.to !== null) inTransition.set(window.to.id, window);
    }
    const emitted = new Set<string>();
    for (const clip of clipOrder(track.clips)) {
      const window = inTransition.get(clip.id);
      if (window !== undefined) {
        if (emitted.has(window.transition.id)) continue;
        emitted.add(window.transition.id);
        const span = window.endUs - window.startUs;
        const linear = span <= 0 ? 1 : Math.min(1, Math.max(0, (timeUs - window.startUs) / span));
        const index = layers.length;
        const from = window.from === null ? null : clipParts(track, window.from, timeUs, index);
        const to = window.to === null ? null : clipParts(track, window.to, timeUs, index);
        layers.push({
          kind: "transition",
          trackId: track.id,
          clipId: window.transition.id,
          index,
          transitionId: window.transition.id,
          xfade: transitionKind(window.transition.kind)?.xfade ?? "fade",
          progress: transitionProgress(window.transition.easing, linear),
          // A blur or a zoom is not a picture, so it takes no part in a Transition.
          from: picture(from?.layer ?? null),
          to: picture(to?.layer ?? null),
          background: trackIndex === bottomPictureTrack ? "black" : "transparent",
        });
        // Sound blends linearly, as FFmpeg's acrossfade and afade do.
        const crossfade = window.transition.audioCrossfade;
        const cutUs = window.to?.timelineStartUs ?? 0;
        if (from?.voice != null) {
          const gain = crossfade
            ? from.voice.gain * (1 - linear)
            : timeUs < cutUs || window.to === null
              ? from.voice.gain
              : 0;
          if (gain > 0) audio.push({ ...from.voice, gain, timelineEndUs: window.endUs });
        }
        if (to?.voice != null) {
          const gain = crossfade
            ? to.voice.gain * linear
            : timeUs >= cutUs || window.from === null
              ? to.voice.gain
              : 0;
          if (gain > 0) audio.push({ ...to.voice, gain });
        }
        continue;
      }
      if (!isClipActiveAt(clip, timeUs)) continue;
      const parts = clipParts(track, clip, timeUs, layers.length);
      if (parts.layer !== null) layers.push(parts.layer);
      if (parts.voice !== null) audio.push(parts.voice);
    }
  });

  return {
    variantId,
    timeUs,
    durationUs: variant.durationUs,
    canvas: PREVIEW_CANVAS_SIZES[variant.aspectRatio],
    layers,
    audio,
  };
}
