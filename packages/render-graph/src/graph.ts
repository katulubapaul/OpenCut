import type { ColorMatrix, ChromaKeyCoefficients } from "@opencut/contracts";
import type { CaptionStyleV1, ClipV1, TransitionV1, VisualTransformV1 } from "./contract-types.js";
import type { ExportPreset } from "./presets.js";

/** Easing names, as in `@opencut/motion`. */
export type Easing = TransitionV1["easing"];

/*
 * The normalized render graph (design: Render Graph and Worker).
 *
 * A Render Job renders one immutable Project revision and variant. The compiler turns it
 * into this directed acyclic graph; the FFmpeg plan builder then turns the graph into one
 * FFmpeg command. Node IDs are derived from Clip IDs and node order is topological with
 * stable tie-breaks, so the same revision always yields the same graph.
 *
 * Times are microseconds on the Timeline unless named `source…`. Pixel values are in the
 * preset's canvas (1920x1080 or 1080x1920), the same coordinates Preview uses.
 */

export interface SourceNode {
  readonly id: string;
  readonly type: "source";
  readonly clipId: string;
  readonly assetId: string;
  /** file: URI of the Source Asset. */
  readonly uri: string;
  readonly mediaKind: "video" | "image" | "audio";
  readonly sourceWidth: number | null;
  readonly sourceHeight: number | null;
  readonly hasAudio: boolean;
}

/**
 * An overlay the Render Worker draws itself, frame by frame, with the Preview's
 * compositor and text renderer (Requirements 9.2, 9.4): a Text Overlay, or a picture with
 * an animation or an opacity. It stands in for a source: the worker writes the frames to a
 * lossless video of the whole canvas (or one picture when no frame changes), whose time 0
 * is Timeline frame `firstFrame` at the preset's frame rate.
 */
export interface DrawnNode {
  readonly id: string;
  readonly type: "drawn";
  readonly clipId: string;
  readonly kind: "text" | "image" | "annotation";
  /** The Clip: its timing, transform, opacity, animation, and text or annotation. */
  readonly clip: ClipV1;
  /** file: URI of the picture, for `image`. */
  readonly imageUri: string | null;
  readonly firstFrame: number;
  readonly frameCount: number;
}

/**
 * The part of a source a Clip uses, stretched to its Timeline duration and starting at
 * `timelineStartUs`. Transitions add trims that reach into a Clip's Handles.
 */
export interface TrimNode {
  readonly id: string;
  readonly type: "trim";
  readonly input: string;
  readonly sourceStartUs: number;
  readonly sourceDurationUs: number;
  readonly timelineStartUs: number;
  readonly timelineDurationUs: number;
}

/** Crop, scale, rotation, and position of a visual layer on the canvas. */
export interface PlaceNode {
  readonly id: string;
  readonly type: "place";
  readonly input: string;
  /** Source rectangle in source pixels after cropping. */
  readonly crop: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  /** Size on the canvas before rotation, at least 1 pixel. */
  readonly width: number;
  readonly height: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly rotationDeg: number;
  /** Opacity of a video overlay, when it has one (0..1). */
  readonly opacity?: number;
  /** Colour correction as rows of [r, g, b, offset], when the Clip has one. */
  readonly color?: ColorMatrix;
  /** Green screen, when the Clip has it (see chroma-key.ts), applied after the colour. */
  readonly key?: ChromaKeyCoefficients;
}

export interface CanvasNode {
  readonly id: string;
  readonly type: "canvas";
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly durationUs: number;
  readonly color: "black";
}

/** Draws `layer` over `base` while `startUs <= t < endUs`. */
export interface OverlayNode {
  readonly id: string;
  readonly type: "overlay";
  readonly base: string;
  readonly layer: string;
  readonly startUs: number;
  readonly endUs: number;
}

/**
 * A Transition over `base` while `startUs <= t < endUs` (Requirements 3, 4.1). Each side
 * is a full-canvas picture: its placed layer (or nothing, for a fade) over the background.
 * The sides are blended by FFmpeg's `xfade` transition `xfade`, with the progress
 * `easing` gives at each frame, as the Preview blends them.
 */
export interface TransitionNode {
  readonly id: string;
  readonly type: "transition";
  readonly base: string;
  readonly transitionId: string;
  readonly xfade: string;
  readonly easing: Easing;
  /** Place node of the outgoing picture; null when fading in. */
  readonly from: string | null;
  /** Place node of the incoming picture; null when fading out. */
  readonly to: string | null;
  readonly background: "black" | "transparent";
  readonly startUs: number;
  readonly endUs: number;
}

/** A linear fade of a sound, in Timeline time. */
export interface AudioFade {
  readonly type: "in" | "out";
  readonly startUs: number;
  readonly durationUs: number;
}

export interface TextItem {
  readonly clipId: string;
  readonly kind: "caption" | "text" | "emphasis";
  readonly text: string;
  /** Resolved style: defaults are filled in as Preview fills them. */
  readonly style: CaptionStyleV1;
  readonly bold: boolean;
  readonly transform: VisualTransformV1 | null;
  readonly startUs: number;
  readonly endUs: number;
}

/** Captions, titles, and emphasis text drawn over `base`, in order. */
export interface TextNode {
  readonly id: string;
  readonly type: "text";
  readonly base: string;
  readonly items: readonly TextItem[];
}

/**
 * Blurs `base` inside a region of the canvas while `startUs <= t < endUs` (a Blur clip).
 * The region is in output pixels, inside the canvas; `padding` more pixels around it are
 * blurred with it, so its edges are blurred with what is around them, as in the Preview.
 */
export interface BlurNode {
  readonly id: string;
  readonly type: "blur";
  readonly base: string;
  readonly shape: "rectangle" | "ellipse";
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly padding: {
    readonly left: number;
    readonly top: number;
    readonly right: number;
    readonly bottom: number;
  };
  /** Gaussian standard deviation in output pixels. */
  readonly sigma: number;
  readonly startUs: number;
  readonly endUs: number;
}

/**
 * A Zoom clip: from `startUs` to `endUs`, the frame shows part of `base` enlarged, as
 * `zoomViewAt` gives it for each frame. `clipStartUs` and `clipEndUs` are where the Zoom
 * clip itself starts and ends, which decide its ease in and out; in a part of a long
 * Timeline they can lie outside the part.
 */
export interface ZoomNode {
  readonly id: string;
  readonly type: "zoom";
  readonly base: string;
  readonly centerX: number;
  readonly centerY: number;
  readonly scale: number;
  readonly rampUs: number;
  readonly clipStartUs: number;
  readonly clipEndUs: number;
  readonly startUs: number;
  readonly endUs: number;
}

/** One Clip's sound: gain, then placed at its Timeline start, then faded by Transitions. */
export interface AudioNode {
  readonly id: string;
  readonly type: "audio";
  readonly input: string;
  readonly gain: number;
  readonly delayUs: number;
  readonly fades: readonly AudioFade[];
  /**
   * Lowering under speech (music Tracks only): the level is `level` during each range,
   * with linear fades of `fadeUs` before and after it. Times are Timeline times.
   */
  readonly ducking?: AudioDucking;
}

export interface AudioDucking {
  readonly level: number;
  readonly fadeUs: number;
  readonly ranges: readonly { readonly startUs: number; readonly endUs: number }[];
}

/** Sums sounds into one stereo track of exactly `durationUs`; silence when empty. */
export interface MixNode {
  readonly id: string;
  readonly type: "mix";
  readonly inputs: readonly string[];
  readonly durationUs: number;
}

export interface EncodeNode {
  readonly id: string;
  readonly type: "encode";
  readonly video: string;
  readonly audio: string;
  readonly preset: ExportPreset;
  readonly outputPath: string;
  /**
   * Set for a still: instead of a video, write the frame at `atUs` (graph time, on the
   * frame grid) as a PNG picture at `outputPath`.
   */
  readonly still?: { readonly atUs: number };
}

export type RenderNode =
  | SourceNode
  | DrawnNode
  | TrimNode
  | PlaceNode
  | CanvasNode
  | OverlayNode
  | TransitionNode
  | TextNode
  | BlurNode
  | ZoomNode
  | AudioNode
  | MixNode
  | EncodeNode;

export interface RenderGraph {
  readonly projectId: string;
  readonly revision: number;
  readonly variantId: string;
  readonly durationUs: number;
  readonly preset: ExportPreset;
  /** Topologically ordered: every node comes after the nodes it reads. */
  readonly nodes: readonly RenderNode[];
  readonly outputNodeId: string;
}

/** The nodes a node reads from. */
export function nodeInputs(node: RenderNode): readonly string[] {
  switch (node.type) {
    case "source":
    case "drawn":
    case "canvas":
      return [];
    case "trim":
    case "place":
    case "audio":
      return [node.input];
    case "overlay":
      return [node.base, node.layer];
    case "transition":
      return [node.base, ...[node.from, node.to].filter((id): id is string => id !== null)];
    case "text":
    case "blur":
    case "zoom":
      return [node.base];
    case "mix":
      return node.inputs;
    case "encode":
      return [node.video, node.audio];
  }
}
