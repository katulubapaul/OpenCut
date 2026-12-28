import type { ClipV1 } from "@opencut/contracts";

export type VisualTransformV1 = NonNullable<ClipV1["transform"]>;
type CaptionContent = Extract<NonNullable<ClipV1["generatedContent"]>, { type: "caption" }>;
export type CaptionStyleV1 = CaptionContent["style"];
