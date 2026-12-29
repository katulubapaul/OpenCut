import { z } from "zod";

import { IdSchema, PositiveIntegerSchema, TimeUsSchema } from "./common.js";

/*
 * Transitions, text styles, and overlay animation. Every field that uses these is
 * optional in the Project format, so Projects saved before these features existed load
 * unchanged (Requirement 10.3). The enums here match @opencut/motion and
 * @opencut/transitions; tests check that they stay in step.
 */

export const EasingSchema = z.enum([
  "linear",
  "ease_in",
  "ease_out",
  "ease_in_out",
  "back",
  "elastic",
  "bounce",
  "step",
]);

/**
 * A Transition on a Track. Between two Clips that touch (a Cut), both ids are set and
 * the Transition is centred on the Cut. With only `toClipId`, the Clip fades in from
 * black (bottom video Track) or transparent; with only `fromClipId`, it fades out.
 */
export const TransitionV1Schema = z
  .object({
    id: IdSchema,
    /** A Transition Kind id from the catalogue, such as "wipe_left". */
    kind: z.string().min(1).max(64),
    fromClipId: IdSchema.nullable(),
    toClipId: IdSchema.nullable(),
    durationUs: PositiveIntegerSchema,
    easing: EasingSchema,
    /** Blend the two Clips' sound over the Transition (or fade it at a Clip edge). */
    audioCrossfade: z.boolean(),
  })
  .strict()
  .refine((transition) => transition.fromClipId !== null || transition.toClipId !== null, {
    message: "A Transition needs at least one Clip",
    path: ["toClipId"],
  });

export const TextStyleV1Schema = z
  .object({
    /** A Bundled Font id, such as "inter". */
    fontId: z.string().min(1).max(64),
    fontSizePx: z.number().positive().max(2_000).finite(),
    fontWeight: z.number().int().min(100).max(900),
    italic: z.boolean(),
    color: z.string().min(1).max(64),
    opacity: z.number().min(0).max(1),
    outline: z
      .object({ color: z.string().min(1).max(64), widthPx: z.number().min(0).max(100).finite() })
      .strict()
      .nullable(),
    shadow: z
      .object({
        color: z.string().min(1).max(64),
        offsetX: z.number().min(-500).max(500).finite(),
        offsetY: z.number().min(-500).max(500).finite(),
        blurPx: z.number().min(0).max(200).finite(),
      })
      .strict()
      .nullable(),
    box: z
      .object({
        color: z.string().min(1).max(64),
        paddingPx: z.number().min(0).max(500).finite(),
        radiusPx: z.number().min(0).max(500).finite(),
      })
      .strict()
      .nullable(),
    align: z.enum(["left", "center", "right"]),
    lineHeight: z.number().min(0.5).max(4).finite(),
    letterSpacingPx: z.number().min(-50).max(200).finite(),
    /** Widest a line may be, as a fraction of the canvas width. */
    maxWidth: z.number().gt(0).max(1),
  })
  .strict();

export const EntrancePresetSchema = z.enum([
  "fade",
  "slide_up",
  "slide_down",
  "slide_left",
  "slide_right",
  "pop",
  "zoom_in",
  "zoom_out",
  "blur_in",
  "spin_in",
  "bounce",
  "drop",
  "wipe",
  "typewriter",
  "word_by_word",
  "letters_rise",
]);

export const EmphasisPresetSchema = z.enum(["pulse", "float", "wiggle", "shake", "glow", "blink"]);

export const KeyframePropertySchema = z.enum(["x", "y", "scale", "rotation", "opacity"]);

const EntranceAnimationV1Schema = z
  .object({ preset: EntrancePresetSchema, durationUs: PositiveIntegerSchema, easing: EasingSchema })
  .strict();

export const KeyframeV1Schema = z
  .object({
    /** Time from the Clip's start. */
    atUs: TimeUsSchema,
    property: KeyframePropertySchema,
    value: z.number().min(-1_000).max(1_000).finite(),
    easing: EasingSchema,
  })
  .strict();

export const ClipAnimationV1Schema = z
  .object({
    in: EntranceAnimationV1Schema.nullable(),
    out: EntranceAnimationV1Schema.nullable(),
    emphasis: z
      .object({
        preset: EmphasisPresetSchema,
        periodUs: z.number().int().min(50_000).max(60_000_000),
        strength: z.number().min(0).max(1),
      })
      .strict()
      .nullable(),
    keyframes: z.array(KeyframeV1Schema).max(500),
  })
  .strict();

export type Easing = z.infer<typeof EasingSchema>;
export type TransitionV1 = z.infer<typeof TransitionV1Schema>;
export type TextStyleV1 = z.infer<typeof TextStyleV1Schema>;
export type KeyframeV1 = z.infer<typeof KeyframeV1Schema>;
export type ClipAnimationV1 = z.infer<typeof ClipAnimationV1Schema>;
