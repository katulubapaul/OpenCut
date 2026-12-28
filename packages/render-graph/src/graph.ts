import type { CaptionStyleV1, VisualTransformV1 } from "./contract-types.js";
import type { ExportPreset } from "./presets.js";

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

/** The part of a source a Clip uses, stretched to its Timeline duration. */
export interface TrimNode {
  readonly id: string;
  readonly type: "trim";
  readonly input: string;
  readonly sourceStartUs: number;
  readonly sourceDurationUs: number;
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

/** One Clip's sound: gain, then placed at its Timeline start. */
export interface AudioNode {
  readonly id: string;
  readonly type: "audio";
  readonly input: string;
  readonly gain: number;
  readonly delayUs: number;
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
}

export type RenderNode =
  | SourceNode
  | TrimNode
  | PlaceNode
  | CanvasNode
  | OverlayNode
  | TextNode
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
    case "canvas":
      return [];
    case "trim":
    case "place":
    case "audio":
      return [node.input];
    case "overlay":
      return [node.base, node.layer];
    case "text":
      return [node.base];
    case "mix":
      return node.inputs;
    case "encode":
      return [node.video, node.audio];
  }
}
