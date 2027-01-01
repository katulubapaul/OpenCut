import type { ClipV1 } from "@opencut/contracts";

/** The style of a Caption clip. */
export type CaptionStyle = Extract<
  NonNullable<ClipV1["generatedContent"]>,
  { type: "caption" }
>["style"];
