import { z } from "zod";

import {
  IdSchema,
  IsoDateTimeSchema,
  ProjectRevisionSchema,
  TimeRangeSchema,
  TimeUsSchema,
} from "./common.js";
import {
  AspectRatioSchema,
  CaptionStyleSchema,
  ClipReframeV1Schema,
  ClipV1Schema,
  TrackKindSchema,
  VisualTransformSchema,
} from "./timeline.js";

const commandTargetSchema = {
  variantId: IdSchema,
};

export const EditCommandV1Schema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("add_clip"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clip: ClipV1Schema,
    })
    .strict(),
  z
    .object({
      type: z.literal("trim_clip"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clipId: IdSchema,
      timelineStartUs: TimeUsSchema,
      timelineDurationUs: z.number().int().positive().safe(),
      sourceStartUs: TimeUsSchema,
      sourceDurationUs: z.number().int().positive().safe(),
    })
    .strict(),
  z
    .object({
      type: z.literal("split_clip"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clipId: IdSchema,
      splitAtUs: TimeUsSchema,
      rightClipId: IdSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("move_clip"),
      ...commandTargetSchema,
      sourceTrackId: IdSchema,
      targetTrackId: IdSchema,
      clipId: IdSchema,
      timelineStartUs: TimeUsSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("duplicate_clip"),
      ...commandTargetSchema,
      sourceTrackId: IdSchema,
      targetTrackId: IdSchema,
      clipId: IdSchema,
      duplicateClipId: IdSchema,
      timelineStartUs: TimeUsSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("delete_clip"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clipId: IdSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("remove_timeline_range"),
      ...commandTargetSchema,
      range: TimeRangeSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("update_caption"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clipId: IdSchema,
      text: z.string(),
      range: TimeRangeSchema,
      style: CaptionStyleSchema,
    })
    .strict(),
  z
    .object({
      /**
       * Replaces every Clip on one caption Track with generated caption Clips, as one
       * undoable edit. Used to generate Captions from a Transcript and to restyle a Track.
       */
      type: z.literal("set_caption_clips"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clips: z.array(ClipV1Schema).max(10_000),
    })
    .strict(),
  z
    .object({
      type: z.literal("add_track"),
      ...commandTargetSchema,
      track: z
        .object({
          id: IdSchema,
          kind: TrackKindSchema,
          order: z.number().int().nonnegative().safe(),
          rippleEnabled: z.boolean(),
        })
        .strict(),
    })
    .strict(),
  z
    .object({
      type: z.literal("set_aspect_ratio"),
      ...commandTargetSchema,
      aspectRatio: AspectRatioSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("apply_layout_template"),
      ...commandTargetSchema,
      templateId: IdSchema,
      clipIds: z.array(IdSchema),
      transforms: z.record(IdSchema, VisualTransformSchema),
    })
    .strict(),
  z
    .object({
      /**
       * Sets or clears a Clip's reframing and the crop it chose, as one edit. Timing is
       * unchanged.
       */
      type: z.literal("set_reframe"),
      ...commandTargetSchema,
      clipId: IdSchema,
      reframe: ClipReframeV1Schema.nullable(),
      transform: VisualTransformSchema.nullable(),
    })
    .strict(),
  z
    .object({
      /** Makes a variant the one the editor shows and edits. Changes no Clip. */
      type: z.literal("select_variant"),
      ...commandTargetSchema,
    })
    .strict(),
  z
    .object({
      type: z.literal("create_variant"),
      sourceVariantId: IdSchema,
      variantId: IdSchema,
      aspectRatio: AspectRatioSchema,
      name: z.string().trim().min(1).max(80),
    })
    .strict(),
]);

export const CommandEnvelopeV1Schema = z
  .object({
    id: IdSchema,
    idempotencyKey: z.string().min(1).max(512),
    expectedRevision: ProjectRevisionSchema,
    actor: z.enum(["creator", "ai"]),
    command: EditCommandV1Schema,
  })
  .strict();

export const HistoryEntryV1Schema = z
  .object({
    id: IdSchema,
    revision: ProjectRevisionSchema,
    appliedAt: IsoDateTimeSchema,
    envelope: CommandEnvelopeV1Schema,
  })
  .strict();

export type EditCommandV1 = z.infer<typeof EditCommandV1Schema>;
export type CommandEnvelopeV1 = z.infer<typeof CommandEnvelopeV1Schema>;
export type HistoryEntryV1 = z.infer<typeof HistoryEntryV1Schema>;
