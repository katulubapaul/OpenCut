import type { ClipV1, TransitionV1 } from "@opencut/contracts";

export type { ClipV1, TransitionV1 };

export type VisualTransformV1 = NonNullable<ClipV1["transform"]>;
type CaptionContent = Extract<NonNullable<ClipV1["generatedContent"]>, { type: "caption" }>;
export type CaptionStyleV1 = CaptionContent["style"];
