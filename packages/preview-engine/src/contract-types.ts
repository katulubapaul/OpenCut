import type { ClipV1, TimelineVariantV1 } from "@opencut/contracts";

export type {
  ClipV1,
  ProjectSnapshotV1,
  SourceAssetV1,
  TimelineVariantV1,
  ClipAnimationV1,
  TextStyleV1,
  TrackV1,
  TransitionV1,
  ColorAdjustmentsV1,
  CanvasRegion,
} from "@opencut/contracts";

export type AspectRatio = TimelineVariantV1["aspectRatio"];
export type VisualTransform = NonNullable<ClipV1["transform"]>;
type CaptionContent = Extract<NonNullable<ClipV1["generatedContent"]>, { type: "caption" }>;
export type CaptionStyle = CaptionContent["style"];
