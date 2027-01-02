import { z } from "zod";

import { MAX_CLIP_GAIN } from "./audio.js";
import { MAX_CLIP_SPEED, MAX_SPEED_UP_RANGES, MIN_CLIP_SPEED } from "./speed.js";

import {
  IdSchema,
  IsoDateTimeSchema,
  ProjectRevisionSchema,
  TimeRangeSchema,
  TimeUsSchema,
} from "./common.js";
import {
  ClipAnimationV1Schema,
  EasingSchema,
  TextStyleV1Schema,
  TransitionV1Schema,
} from "./overlays.js";
import {
  AspectRatioSchema,
  CaptionStyleSchema,
  ClipReframeV1Schema,
  ClipV1Schema,
  MarkerV1Schema,
  ColorAdjustmentsV1Schema,
  ChromaKeyV1Schema,
  EquationV1Schema,
  CanvasRegionSchema,
  ZoomFields,
  AnnotationFields,
  MAX_BLUR_STRENGTH_PX,
  DuckingV1Schema,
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
      /**
       * Makes room at `atUs`: on every Track, Clips that start there or later, and
       * Markers, move later by `durationUs` (for an intro before the lesson). No Clip may
       * run across `atUs`.
       */
      type: z.literal("insert_timeline_gap"),
      ...commandTargetSchema,
      atUs: TimeUsSchema,
      durationUs: z
        .number()
        .int()
        .positive()
        .max(24 * 3_600_000_000),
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
      /**
       * Adds a Transition, or replaces the one with the same id or on the same Clip edges.
       * A duration longer than the Clips allow is shortened to the longest possible.
       */
      type: z.literal("set_transition"),
      ...commandTargetSchema,
      trackId: IdSchema,
      transition: TransitionV1Schema,
    })
    .strict(),
  z
    .object({
      type: z.literal("remove_transition"),
      ...commandTargetSchema,
      trackId: IdSchema,
      transitionId: IdSchema,
    })
    .strict(),
  z
    .object({
      /** Sets the same Transition on every Cut of a Track, replacing the ones there. */
      type: z.literal("apply_transition_to_track"),
      ...commandTargetSchema,
      trackId: IdSchema,
      /** New Transition ids are `<idPrefix>~<from Clip id>`. */
      idPrefix: z.string().min(1).max(64),
      kind: z.string().min(1).max(64),
      durationUs: z.number().int().positive().safe(),
      easing: EasingSchema,
      audioCrossfade: z.boolean(),
    })
    .strict(),
  z
    .object({
      /** Places an overlay: position, scale, rotation, and opacity. Timing is unchanged. */
      type: z.literal("set_clip_transform"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clipId: IdSchema,
      transform: VisualTransformSchema,
      opacity: z.number().min(0).max(1),
    })
    .strict(),
  z
    .object({
      /** Sets a video or picture Clip's colour correction; null removes it. */
      type: z.literal("set_clip_color"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clipId: IdSchema,
      color: ColorAdjustmentsV1Schema.nullable(),
    })
    .strict(),
  z
    .object({
      /**
       * Shows a new picture of an edited equation in an equation Clip: the Clip plays
       * `assetId` and keeps `equation` as its LaTeX. Its timing and placement are kept.
       */
      type: z.literal("set_clip_equation"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clipId: IdSchema,
      assetId: IdSchema,
      equation: EquationV1Schema,
    })
    .strict(),
  z
    .object({
      /** Turns green screen on for a video or picture Clip, or changes it; null turns it off. */
      type: z.literal("set_clip_chroma_key"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clipId: IdSchema,
      chromaKey: ChromaKeyV1Schema.nullable(),
    })
    .strict(),
  z
    .object({
      /** Changes a Blur clip: its shape, the part of the canvas it covers, and strength. */
      type: z.literal("update_blur"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clipId: IdSchema,
      shape: z.enum(["rectangle", "ellipse"]),
      region: CanvasRegionSchema,
      strengthPx: z.number().min(1).max(MAX_BLUR_STRENGTH_PX),
    })
    .strict(),
  z
    .object({
      /**
       * Makes every Clip of the variant that plays `fromAssetId` play `toAssetId` instead,
       * with the same timing: for a copy of a file, such as one with cleaned-up sound.
       * The source's Transcripts are copied to the new file when it has none.
       */
      type: z.literal("replace_clip_asset"),
      ...commandTargetSchema,
      fromAssetId: IdSchema,
      toAssetId: IdSchema,
    })
    .strict(),
  z
    .object({
      /** Changes an annotation: its shape, where it is, its colour, line and label. */
      type: z.literal("update_annotation"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clipId: IdSchema,
      ...AnnotationFields,
    })
    .strict(),
  z
    .object({
      /** Changes a Zoom clip: the point it zooms towards, how far, and how fast. */
      type: z.literal("update_zoom"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clipId: IdSchema,
      ...ZoomFields,
    })
    .strict(),
  z
    .object({
      /** Sets how music is lowered under speech; null turns ducking off. */
      type: z.literal("set_ducking"),
      ...commandTargetSchema,
      ducking: DuckingV1Schema.nullable(),
    })
    .strict(),
  z
    .object({
      /** Adds a Marker, or changes the one with the same id. */
      type: z.literal("set_marker"),
      ...commandTargetSchema,
      marker: MarkerV1Schema,
    })
    .strict(),
  z
    .object({
      type: z.literal("remove_marker"),
      ...commandTargetSchema,
      markerId: IdSchema,
    })
    .strict(),
  z
    .object({
      /**
       * Holds a frame: splits the video Clip at `atUs` (when inside it), moves the Clips
       * after `atUs` on the Track later by the freeze's length, and puts `frame` (a
       * picture Clip of that frame) in the gap. One edit.
       */
      type: z.literal("insert_freeze_frame"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clipId: IdSchema,
      atUs: z.number().int().nonnegative().safe(),
      rightClipId: IdSchema,
      frame: ClipV1Schema,
    })
    .strict(),
  z
    .object({
      /**
       * Plays a Clip faster or slower. Its source range is kept and its Timeline length
       * changes. With `ripple`, later Clips on the same Track move by the change in length.
       */
      type: z.literal("set_clip_speed"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clipId: IdSchema,
      speed: z.number().finite().min(MIN_CLIP_SPEED).max(MAX_CLIP_SPEED),
      ripple: z.boolean(),
    })
    .strict(),
  z
    .object({
      /**
       * Plays parts of the Timeline faster, such as pauses without speech: on every
       * ripple Track, what plays in each range is played `speed` times faster (video and
       * sound pieces are split off and sped up; text, pictures and graphics get shorter),
       * and everything after it moves earlier. Ranges are in today's Timeline time, in
       * order, without overlaps.
       */
      type: z.literal("speed_up_timeline_ranges"),
      ...commandTargetSchema,
      ranges: z.array(TimeRangeSchema).min(1).max(MAX_SPEED_UP_RANGES),
      speed: z.number().finite().gt(1).max(MAX_CLIP_SPEED),
    })
    .strict(),
  z
    .object({
      /** A Clip's sound: volume, mute, and fades. Timing and picture are unchanged. */
      type: z.literal("set_clip_audio"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clipId: IdSchema,
      gain: z.number().min(0).max(MAX_CLIP_GAIN),
      muted: z.boolean(),
      fadeInUs: z.number().int().nonnegative().safe(),
      fadeOutUs: z.number().int().nonnegative().safe(),
    })
    .strict(),
  z
    .object({
      type: z.literal("update_text"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clipId: IdSchema,
      text: z.string().max(5_000),
      textStyle: TextStyleV1Schema,
    })
    .strict(),
  z
    .object({
      type: z.literal("set_clip_animation"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clipId: IdSchema,
      animation: ClipAnimationV1Schema.nullable(),
    })
    .strict(),
  z
    .object({
      /**
       * Applies a Title Preset to a Text Overlay: style, position inside the version's Safe
       * Zone, and animation, in one edit. The text is kept.
       */
      type: z.literal("apply_title_preset"),
      ...commandTargetSchema,
      trackId: IdSchema,
      clipId: IdSchema,
      presetId: z.string().min(1).max(64),
    })
    .strict(),
  z
    .object({
      /**
       * Gives Text Overlays one Text Style, and the animation too when it is given, in one
       * edit: copying a style to other overlays, or applying a saved Title Preset. Their
       * text, timing, and position are kept.
       */
      type: z.literal("style_text_overlays"),
      ...commandTargetSchema,
      targets: z
        .array(z.object({ trackId: IdSchema, clipId: IdSchema }).strict())
        .min(1)
        .max(500),
      textStyle: TextStyleV1Schema,
      animation: ClipAnimationV1Schema.nullable().optional(),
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
