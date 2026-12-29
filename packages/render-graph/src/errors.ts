/** Why a render graph cannot be built or used. Messages are plain and say what to fix. */
export const RENDER_GRAPH_ISSUE_CODES = {
  variantMissing: "RENDER_VARIANT_MISSING",
  aspectMismatch: "RENDER_ASPECT_MISMATCH",
  emptyTimeline: "RENDER_EMPTY_TIMELINE",
  assetMissing: "RENDER_ASSET_MISSING",
  assetUnavailable: "RENDER_ASSET_UNAVAILABLE",
  assetUnsupported: "RENDER_ASSET_UNSUPPORTED",
  speedUnsupported: "RENDER_SPEED_UNSUPPORTED",
  cycle: "RENDER_GRAPH_CYCLE",
  danglingInput: "RENDER_GRAPH_DANGLING_INPUT",
  duplicateNode: "RENDER_GRAPH_DUPLICATE_NODE",
  outputCount: "RENDER_GRAPH_OUTPUT_COUNT",
  dimensions: "RENDER_DIMENSIONS_INVALID",
  frameRate: "RENDER_FRAME_RATE_INVALID",
  encoder: "RENDER_ENCODER_UNSUPPORTED",
  outputPath: "RENDER_OUTPUT_PATH_INVALID",
  transition: "RENDER_TRANSITION_INVALID",
  overlayUnsupported: "RENDER_OVERLAY_UNSUPPORTED",
} as const;

export type RenderGraphIssueCode =
  (typeof RENDER_GRAPH_ISSUE_CODES)[keyof typeof RENDER_GRAPH_ISSUE_CODES];

export interface RenderGraphIssue {
  readonly code: RenderGraphIssueCode;
  readonly message: string;
  /** The Clip or node the issue is about, when there is one. */
  readonly clipId?: string;
  readonly nodeId?: string;
}

export class RenderGraphError extends Error {
  public constructor(public readonly issues: readonly RenderGraphIssue[]) {
    super(issues.map((issue) => issue.message).join(" "));
    this.name = "RenderGraphError";
  }
}
