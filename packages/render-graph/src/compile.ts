import {
  colorMatrix,
  isClipAudible,
  isNeutralColor,
  speechRanges,
  MAX_CLIP_SPEED,
  MIN_CLIP_SPEED,
  type ClipV1,
  type ProjectSnapshotV1,
  type TrackV1,
} from "@opencut/contracts";
import {
  bottomPictureTrackIndex,
  compositionTrackOrder,
  DEFAULT_CAPTION_STYLE,
  placeLayer,
  sourceTimeThrough,
  transitionWindows,
  type TransitionWindow,
  PREVIEW_CANVAS_SIZES,
} from "@opencut/preview-engine";
import { transitionKind } from "@opencut/transitions";

import type { CaptionStyleV1 } from "./contract-types.js";
import {
  RENDER_GRAPH_ISSUE_CODES as CODES,
  RenderGraphError,
  type RenderGraphIssue,
} from "./errors.js";
import type {
  AudioFade,
  AudioNode,
  BlurNode,
  ZoomNode,
  CanvasNode,
  EncodeNode,
  MixNode,
  PlaceNode,
  RenderGraph,
  RenderNode,
  TextItem,
  TrimNode,
} from "./graph.js";
import { EXPORT_PRESETS, type ExportPreset, type ExportPresetId } from "./presets.js";
import { stillGraph } from "./segments.js";
import { validateRenderGraph } from "./validate.js";

/*
 * Compiles one Project revision and variant into a render graph (Requirements 2.3, 3.5,
 * 6.2, 8.2). It follows Preview's composition rules exactly, so the export shows what
 * the Creator saw:
 * - Layers are drawn in Track order (ascending order, then Track ID), Clips by start
 *   time then ID; later layers cover earlier ones. Text keeps its place in that order.
 * - A visual Clip is cropped, contained in the canvas, scaled, rotated, and offset with
 *   the compositor's own placement function.
 * - Video and audio Clips with a positive gain that are not muted are heard when the asset
 *   has sound, at their volume and with their fades.
 * - Captions, titles, and emphasis use Preview's default styles; chapter markers are
 *   Timeline metadata and are not drawn.
 * - Text Overlays and pictures with an animation or opacity are drawn by the Render Worker
 *   with the Preview's own compositor (drawn nodes), so they match the Preview.
 * - Transitions blend full-canvas pictures of both Clips with FFmpeg's xfade over the
 *   same window and with the same eased progress as the Preview, and sound crossfades
 *   linearly (Requirements 3, 4.1).
 * Every Clip that uses a missing, unavailable, or unusable asset is reported, so the
 * Creator can fix them all at once instead of one failed render at a time.
 */

export interface CompileRenderGraphOptions {
  readonly variantId?: string;
  readonly preset: ExportPresetId | ExportPreset;
  /**
   * Absolute path of the MP4 to write, or of the PNG for a still; must be inside
   * `renderRoot`.
   */
  readonly outputPath: string;
  readonly renderRoot: string;
  /** Save only the frame shown at this Timeline time, as a PNG picture (see stillGraph). */
  readonly stillAtUs?: number;
  /**
   * False leaves caption Tracks out of the picture, for platforms that show captions from
   * a separate file (SRT or WebVTT). Default true: captions are burned into the video.
   */
  readonly burnCaptions?: boolean;
}

/**
 * Timeline duration / source duration the encoder pipeline supports: the inverse of the
 * Clip speeds the editor offers (25% to 400%), with a little room for rounding.
 */
export const MIN_SPEED = 1 / MAX_CLIP_SPEED - 1e-6;
export const MAX_SPEED = 1 / MIN_CLIP_SPEED + 1e-6;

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

/** A drawable Clip picture: its source size and where it goes on the canvas. */
interface Picture {
  readonly width: number;
  readonly height: number;
  readonly placement: NonNullable<ReturnType<typeof placeLayer>>;
  readonly image: boolean;
  /** Drawn by the Render Worker over the whole canvas (a DrawnNode). */
  readonly drawn: boolean;
}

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
  // Music under speech is lowered at the same times as in the Preview.
  const ducking = variant.ducking;
  const musicTracks = new Set(ducking?.musicTrackIds ?? []);
  const speech = ducking === undefined ? [] : speechRanges(snapshot, variant, ducking);

  const flushText = () => {
    if (pendingText.length === 0) return;
    const id = `text:${String(textBatch)}`;
    textBatch += 1;
    nodes.push({ id, type: "text", base: video, items: pendingText });
    video = id;
    pendingText = [];
  };

  const tracks = compositionTrackOrder(
    options.burnCaptions === false
      ? variant.tracks.filter((track) => track.kind !== "caption")
      : variant.tracks,
  );
  const bottomTrack = bottomPictureTrackIndex(tracks);

  /**
   * Overlays the Render Worker draws itself, as the Preview draws them: Text Overlays (text
   * with a Text Style) and pictures with an animation or an opacity.
   */
  const drawnKind = (track: TrackV1, clip: ClipV1): "text" | "image" | "annotation" | null => {
    if (track.kind === "audio") return null;
    if (clip.assetId === null) {
      const content = clip.generatedContent;
      if (content?.type === "annotation") return "annotation";
      return content?.type === "text" && content.textStyle !== undefined ? "text" : null;
    }
    const asset = snapshot.assets[clip.assetId];
    const animated = (clip.animation ?? null) !== null || clip.opacity !== undefined;
    return asset?.availability === "available" && asset.kind === "image" && animated
      ? "image"
      : null;
  };
  const fullCanvas = placeLayer(canvas.width, canvas.height, canvas, null);
  const drawnPicture: Picture | null =
    fullCanvas === null ? null : { ...canvas, placement: fullCanvas, image: false, drawn: true };

  /** Where each drawn overlay's file starts on the Timeline, by Clip id. */
  const drawnStartUs = new Map<string, number>();

  /** A Clip's picture, when it can be drawn: what a Transition side needs. */
  const pictureOf = (track: TrackV1, clip: ClipV1): Picture | null => {
    if (drawnKind(track, clip) !== null) return drawnPicture;
    if (clip.assetId === null || track.kind === "audio") return null;
    const asset = snapshot.assets[clip.assetId];
    if (asset?.availability !== "available") return null;
    if (asset.kind !== "video" && asset.kind !== "image") return null;
    const stream = asset.probe.streams.find(
      (item) => item.kind === "video" && item.width !== null && item.height !== null,
    );
    if (stream?.width == null || stream.height == null) return null;
    const speed = clip.timelineDurationUs / clip.sourceDurationUs;
    if (asset.kind !== "image" && (speed < MIN_SPEED || speed > MAX_SPEED)) return null;
    const placement = placeLayer(stream.width, stream.height, canvas, clip.transform);
    if (placement === null) return null;
    return {
      width: stream.width,
      height: stream.height,
      placement,
      image: asset.kind === "image",
      drawn: false,
    };
  };

  /** A place node for `trimId` that draws `clip` as `picture` places it. */
  const placeNode = (id: string, trimId: string, clip: ClipV1, picture: Picture): PlaceNode => {
    const { placement } = picture;
    const cropX = Math.min(Math.max(Math.floor(placement.sx), 0), picture.width - 1);
    const cropY = Math.min(Math.max(Math.floor(placement.sy), 0), picture.height - 1);
    return {
      id,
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
      // A video overlay's opacity (pictures and text draw their own).
      ...(!picture.image && !picture.drawn && clip.opacity !== undefined && clip.opacity < 1
        ? { opacity: clip.opacity }
        : {}),
      ...(isNeutralColor(clip.color) || clip.color === undefined
        ? {}
        : { color: colorMatrix(clip.color) }),
    };
  };

  /** A trim of `clip`'s source over Timeline time `startUs..endUs`, Handles included. */
  const spanTrim = (
    id: string,
    sourceId: string,
    clip: ClipV1,
    image: boolean,
    startUs: number,
    endUs: number,
  ): TrimNode => {
    const fileStartUs = drawnStartUs.get(clip.id);
    if (fileStartUs !== undefined) {
      // A drawn overlay's file runs in Timeline time from `fileStartUs`.
      return {
        id,
        type: "trim",
        input: sourceId,
        sourceStartUs: Math.max(0, Math.round(startUs - fileStartUs)),
        sourceDurationUs: endUs - startUs,
        timelineStartUs: startUs,
        timelineDurationUs: endUs - startUs,
      };
    }
    const sourceStartUs = image ? 0 : Math.max(0, sourceTimeThrough(clip, startUs));
    const sourceEndUs = image ? endUs - startUs : sourceTimeThrough(clip, endUs);
    return {
      id,
      type: "trim",
      input: sourceId,
      sourceStartUs,
      sourceDurationUs: Math.max(1, sourceEndUs - sourceStartUs),
      timelineStartUs: startUs,
      timelineDurationUs: endUs - startUs,
    };
  };

  /** A Blur clip's node (without its base), or null when its region is off the canvas. */
  const blurNode = (
    clipId: string,
    content: Extract<NonNullable<ClipV1["generatedContent"]>, { type: "blur" }>,
    startUs: number,
    endUs: number,
  ): Omit<BlurNode, "base"> | null => {
    const { width: W, height: H } = preset;
    // Strength is in pixels of the Timeline's canvas (1920 wide in 16:9), as in the Preview.
    const toPx = W / PREVIEW_CANVAS_SIZES[preset.aspectRatio].width;
    const x0 = Math.max(0, Math.round(content.region.x * W));
    const y0 = Math.max(0, Math.round(content.region.y * H));
    const x1 = Math.min(W, Math.round((content.region.x + content.region.width) * W));
    const y1 = Math.min(H, Math.round((content.region.y + content.region.height) * H));
    if (x1 - x0 < 2 || y1 - y0 < 2) return null;
    const sigma = content.strengthPx * toPx;
    const reach = Math.ceil(sigma * 3);
    return {
      id: `blur:${clipId}`,
      type: "blur",
      shape: content.shape,
      x: x0,
      y: y0,
      width: x1 - x0,
      height: y1 - y0,
      padding: {
        left: Math.min(reach, x0),
        top: Math.min(reach, y0),
        right: Math.min(reach, W - x1),
        bottom: Math.min(reach, H - y1),
      },
      sigma,
      startUs,
      endUs,
    };
  };

  tracks.forEach((track, trackIndex) => {
    const windows = transitionWindows(track);
    const clipsById = new Map(track.clips.map((clip) => [clip.id, clip]));
    // A Transition is drawn when each of its sides is a picture or a drawn overlay. Plain
    // text and captions are drawn by the caption renderer, so their Transitions are not.
    const drawn = windows.filter((window) =>
      [window.from, window.to].every((side) => side === null || pictureOf(track, side) !== null),
    );
    const drawnInto = new Map<string, TransitionWindow>();
    const drawnOutOf = new Map<string, TransitionWindow>();
    for (const window of drawn) {
      if (window.to !== null) drawnInto.set(window.to.id, window);
      if (window.from !== null) drawnOutOf.set(window.from.id, window);
    }

    /** The drawn overlay of `clip`, covering the Clip and its Transitions, frame-aligned. */
    const pushDrawn = (
      clip: ClipV1,
      kind: "text" | "image" | "annotation",
      imageUri: string | null,
    ) => {
      const startUs = Math.min(clip.timelineStartUs, drawnInto.get(clip.id)?.startUs ?? Infinity);
      const endUs = Math.max(
        clip.timelineStartUs + clip.timelineDurationUs,
        drawnOutOf.get(clip.id)?.endUs ?? -Infinity,
      );
      const firstFrame = Math.floor((startUs * preset.fps) / 1_000_000);
      const frameCount = Math.max(1, Math.ceil((endUs * preset.fps) / 1_000_000) - firstFrame);
      drawnStartUs.set(clip.id, (firstFrame * 1_000_000) / preset.fps);
      nodes.push({
        id: `source:${clip.id}`,
        type: "drawn",
        clipId: clip.id,
        kind,
        clip,
        imageUri,
        firstFrame,
        frameCount,
      });
    };

    /** Draws `clip` as `picture` from `trimId` while it is not in a Transition. */
    const pushSolo = (clip: ClipV1, trimId: string, picture: Picture) => {
      const soloStartUs = drawnInto.get(clip.id)?.endUs ?? clip.timelineStartUs;
      const soloEndUs =
        drawnOutOf.get(clip.id)?.startUs ?? clip.timelineStartUs + clip.timelineDurationUs;
      if (soloEndUs <= soloStartUs) return;
      flushText();
      const place = placeNode(`place:${clip.id}`, trimId, clip, picture);
      nodes.push(place);
      const overlayId = `overlay:${clip.id}`;
      nodes.push({
        id: overlayId,
        type: "overlay",
        base: video,
        layer: place.id,
        startUs: soloStartUs,
        endUs: soloEndUs,
      });
      video = overlayId;
    };

    for (const clip of clipOrder(track.clips)) {
      const startUs = clip.timelineStartUs;
      const endUs = clip.timelineStartUs + clip.timelineDurationUs;
      if (clip.assetId === null) {
        const content = clip.generatedContent;
        const drawnAs = drawnKind(track, clip);
        if ((drawnAs === "text" || drawnAs === "annotation") && drawnPicture !== null) {
          pushDrawn(clip, drawnAs, null);
          const trim = spanTrim(
            `trim:${clip.id}`,
            `source:${clip.id}`,
            clip,
            false,
            startUs,
            endUs,
          );
          nodes.push(trim);
          pushSolo(clip, trim.id, drawnPicture);
          continue;
        }
        if (content?.type === "zoom") {
          // Text below it in the order is drawn first, so the zoom enlarges it too.
          flushText();
          const node: ZoomNode = {
            id: `zoom:${clip.id}`,
            type: "zoom",
            base: video,
            centerX: content.center.x,
            centerY: content.center.y,
            scale: content.scale,
            rampUs: content.rampUs,
            clipStartUs: clip.timelineStartUs,
            clipEndUs: clip.timelineStartUs + clip.timelineDurationUs,
            startUs,
            endUs,
          };
          nodes.push(node);
          video = node.id;
          continue;
        }
        if (content?.type === "blur") {
          const blur = blurNode(clip.id, content, startUs, endUs);
          if (blur !== null) {
            // Text below it in the order is drawn first, so the blur covers it too.
            flushText();
            const node: BlurNode = { ...blur, base: video };
            nodes.push(node);
            video = blur.id;
          }
          continue;
        }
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
        isClipAudible(clip) &&
        asset.kind !== "image" &&
        asset.probe.streams.some((stream) => stream.kind === "audio");
      if (!visual && !audible) continue;

      const stream = asset.probe.streams.find(
        (item) => item.kind === "video" && item.width !== null && item.height !== null,
      );
      if (visual && stream === undefined) {
        issues.push({
          code: CODES.assetUnsupported,
          clipId: clip.id,
          message: `${fileName(asset.sourceUri)} has no picture OpenCut can read, so its clip at ${seconds(startUs)} cannot be exported.`,
        });
        continue;
      }
      if (visual && asset.kind === "video" && (clip.animation ?? null) !== null) {
        issues.push({
          code: CODES.overlayUnsupported,
          clipId: clip.id,
          message: `The video clip at ${seconds(startUs)} has an animation, which exports cannot draw yet. Remove its animation, or animate a picture instead.`,
        });
        continue;
      }
      const speed = clip.timelineDurationUs / clip.sourceDurationUs;
      if (asset.kind !== "image" && (speed < MIN_SPEED || speed > MAX_SPEED)) {
        issues.push({
          code: CODES.speedUnsupported,
          clipId: clip.id,
          message: `The clip at ${seconds(startUs)} plays at a speed exports do not support yet (between 25% and 400%).`,
        });
        continue;
      }

      const sourceId = `source:${clip.id}`;
      const trimId = `trim:${clip.id}`;
      if (drawnKind(track, clip) === "image" && drawnPicture !== null) {
        pushDrawn(clip, "image", asset.sourceUri);
        nodes.push(spanTrim(trimId, sourceId, clip, false, startUs, endUs));
        pushSolo(clip, trimId, drawnPicture);
        continue;
      }
      nodes.push({
        id: sourceId,
        type: "source",
        clipId: clip.id,
        assetId: asset.id,
        uri: asset.sourceUri,
        mediaKind: asset.kind === "image" ? "image" : asset.kind === "audio" ? "audio" : "video",
        sourceWidth: stream?.width ?? null,
        sourceHeight: stream?.height ?? null,
        hasAudio: audible,
      });
      nodes.push({
        id: trimId,
        type: "trim",
        input: sourceId,
        sourceStartUs: clip.sourceStartUs,
        sourceDurationUs: clip.sourceDurationUs,
        timelineStartUs: startUs,
        timelineDurationUs: clip.timelineDurationUs,
      });

      const picture = visual ? pictureOf(track, clip) : null;
      // Outside its Transitions, the Clip is drawn on its own.
      if (picture !== null) pushSolo(clip, trimId, picture);

      if (audible && clip.gain !== null) {
        // Sound crossfades linearly over a Transition, reaching into the Handles at a Cut,
        // and fades at a Clip edge (Requirement 3), as the Preview plays it.
        let audioStartUs = startUs;
        let audioEndUs = endUs;
        const fades: AudioFade[] = [];
        for (const window of windows) {
          if (!window.transition.audioCrossfade) continue;
          const durationUs = window.endUs - window.startUs;
          if (window.to?.id === clip.id) {
            if (window.from !== null) audioStartUs = window.startUs;
            fades.push({ type: "in", startUs: window.startUs, durationUs });
          }
        }
        for (const window of windows) {
          if (!window.transition.audioCrossfade) continue;
          const durationUs = window.endUs - window.startUs;
          if (window.from?.id === clip.id) {
            if (window.to !== null) audioEndUs = window.endUs;
            fades.push({ type: "out", startUs: window.startUs, durationUs });
          }
        }
        // The Clip's own fades, as the Preview plays them (clipAudioLevelAt).
        const fadeInUs = clip.fadeInUs ?? 0;
        const fadeOutUs = clip.fadeOutUs ?? 0;
        if (fadeInUs > 0) fades.push({ type: "in", startUs, durationUs: fadeInUs });
        if (fadeOutUs > 0) {
          fades.push({ type: "out", startUs: endUs - fadeOutUs, durationUs: fadeOutUs });
        }
        let audioTrim = trimId;
        if (audioStartUs !== startUs || audioEndUs !== endUs) {
          const trim = spanTrim(
            `trim:${clip.id}:audio`,
            sourceId,
            clip,
            false,
            audioStartUs,
            audioEndUs,
          );
          nodes.push(trim);
          audioTrim = trim.id;
        }
        // The speech ranges whose fades reach into this sound.
        const lowered =
          ducking === undefined || !musicTracks.has(track.id)
            ? []
            : speech.filter(
                (range) =>
                  range.startUs - ducking.fadeUs < audioEndUs &&
                  range.endUs + ducking.fadeUs > audioStartUs,
              );
        const node: AudioNode = {
          id: `audio:${clip.id}`,
          type: "audio",
          input: audioTrim,
          gain: clip.gain,
          delayUs: audioStartUs,
          fades,
          ...(ducking === undefined || lowered.length === 0
            ? {}
            : { ducking: { level: ducking.level, fadeUs: ducking.fadeUs, ranges: lowered } }),
        };
        nodes.push(node);
        audio.push(node);
      }
    }

    for (const window of drawn) {
      const side = (clip: ClipV1 | null, name: "from" | "to"): string | null => {
        if (clip === null || !clipsById.has(clip.id)) return null;
        const picture = pictureOf(track, clip);
        if (picture === null) return null;
        const prefix = `${window.transition.id}:${name}`;
        const trim = spanTrim(
          `side-trim:${prefix}`,
          `source:${clip.id}`,
          clip,
          picture.image,
          window.startUs,
          window.endUs,
        );
        const place = placeNode(`side:${prefix}`, trim.id, clip, picture);
        nodes.push(trim, place);
        return place.id;
      };
      flushText();
      const from = side(window.from, "from");
      const to = side(window.to, "to");
      const id = `transition:${window.transition.id}`;
      nodes.push({
        id,
        type: "transition",
        base: video,
        transitionId: window.transition.id,
        xfade: transitionKind(window.transition.kind)?.xfade ?? "fade",
        easing: window.transition.easing,
        from,
        to,
        background: trackIndex === bottomTrack ? "black" : "transparent",
        startUs: window.startUs,
        endUs: window.endUs,
      });
      video = id;
    }
  });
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
  const full: RenderGraph = {
    projectId: snapshot.projectId,
    revision: snapshot.revision,
    variantId,
    durationUs: variant.durationUs,
    preset,
    nodes,
    outputNodeId: encode.id,
  };
  const graph =
    options.stillAtUs === undefined
      ? full
      : variant.durationUs === 0
        ? // Nothing to save; validation reports the empty timeline.
          {
            ...full,
            nodes: nodes.map((node) =>
              node === encode ? { ...encode, still: { atUs: 0 } } : node,
            ),
          }
        : stillGraph(full, options.stillAtUs, options.outputPath);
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
