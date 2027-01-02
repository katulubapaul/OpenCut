import { z } from "zod";

import { ClipAnimationV1Schema, TextStyleV1Schema, TransitionV1Schema } from "./overlays.js";
import { MAX_ZOOM_RAMP_US, MAX_ZOOM_SCALE, MIN_ZOOM_SCALE } from "./zoom.js";
import { ANNOTATION_SHAPES, MAX_ANNOTATION_STROKE_PX, MAX_KEYS_LABEL } from "./annotations.js";
import { CODE_LANGUAGES, CODE_THEMES, MAX_CODE_CHARS, MAX_CODE_LINES } from "./code.js";
import { CARD_KINDS, MAX_CARD_ITEM, MAX_CARD_ITEMS, MAX_CARD_TITLE } from "./cards.js";

import {
  IdSchema,
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  TimeUsSchema,
} from "./common.js";

/** 16:9 (YouTube), 9:16 (TikTok, Reels, Shorts), 1:1 (square), 4:5 (portrait feed posts). */
export const AspectRatioSchema = z.enum(["16:9", "9:16", "1:1", "4:5"]);
export const SafeZonePresetSchema = z.enum(["youtube", "tiktok", "instagram"]);
/** Export Presets: YouTube in 1080p or 4K, and TikTok. */
export const ExportPresetIdSchema = z.enum([
  "youtube",
  "youtube_4k",
  "tiktok",
  "instagram_square",
  "instagram_portrait",
]);
export type ExportPresetId = z.infer<typeof ExportPresetIdSchema>;
export const TrackKindSchema = z.enum(["video", "audio", "caption", "graphic"]);
export const AssetKindSchema = z.enum(["video", "audio", "image", "document"]);
export const AssetAvailabilitySchema = z.enum(["available", "missing", "unsupported"]);

export const MediaStreamSchema = z
  .object({
    index: NonNegativeIntegerSchema,
    kind: z.enum(["video", "audio", "subtitle", "data"]),
    codec: z.string().min(1),
    durationUs: TimeUsSchema.nullable(),
    width: PositiveIntegerSchema.nullable(),
    height: PositiveIntegerSchema.nullable(),
    frameRate: z.number().positive().finite().nullable(),
    sampleRate: PositiveIntegerSchema.nullable(),
    channels: PositiveIntegerSchema.nullable(),
  })
  .strict();

export const MediaProbeSchema = z
  .object({
    format: z.string().min(1),
    durationUs: TimeUsSchema,
    sizeBytes: NonNegativeIntegerSchema,
    streams: z.array(MediaStreamSchema),
  })
  .strict();

export const ProxyDescriptorSchema = z
  .object({
    uri: z.string().min(1),
    width: PositiveIntegerSchema,
    height: PositiveIntegerSchema,
    codec: z.string().min(1),
    status: z.enum(["queued", "generating", "ready", "failed"]),
  })
  .strict();

export const SourceAssetV1Schema = z
  .object({
    id: IdSchema,
    kind: AssetKindSchema,
    sourceUri: z.string().min(1),
    fingerprint: z.string().min(1),
    probe: MediaProbeSchema,
    proxy: ProxyDescriptorSchema.nullable(),
    availability: AssetAvailabilitySchema,
  })
  .strict();

export const VisualTransformSchema = z
  .object({
    x: z.number().finite(),
    y: z.number().finite(),
    scale: z.number().positive().finite(),
    rotationDeg: z.number().finite(),
    cropTop: z.number().min(0).max(1),
    cropRight: z.number().min(0).max(1),
    cropBottom: z.number().min(0).max(1),
    cropLeft: z.number().min(0).max(1),
  })
  .strict();

export const CaptionStyleSchema = z
  .object({
    fontFamily: z.string().min(1),
    fontSizePx: z.number().positive().finite(),
    color: z.string().min(1),
    backgroundColor: z.string().min(1).nullable(),
    align: z.enum(["left", "center", "right"]),
  })
  .strict();

/** Strongest blur, in pixels of the full-resolution canvas (Gaussian sigma). */
export const MAX_BLUR_STRENGTH_PX = 100;

/**
 * Part of the canvas, as fractions of its width and height from the top-left corner. A
 * region may reach past the edges; only the part on the canvas has an effect.
 */
export const CanvasRegionSchema = z
  .object({
    x: z.number().min(-1).max(1),
    y: z.number().min(-1).max(1),
    width: z.number().min(0.01).max(2),
    height: z.number().min(0.01).max(2),
  })
  .strict();

export type CanvasRegion = z.infer<typeof CanvasRegionSchema>;

/** A Zoom clip's settings (see zoom.ts). */
export const ZoomFields = {
  center: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).strict(),
  scale: z.number().min(MIN_ZOOM_SCALE).max(MAX_ZOOM_SCALE),
  rampUs: z.number().int().min(0).max(MAX_ZOOM_RAMP_US),
};

/** An annotation's settings (see annotations.ts). */
const point = z.number().min(-0.5).max(1.5);
export const AnnotationFields = {
  shape: z.enum(ANNOTATION_SHAPES),
  x1: point,
  y1: point,
  x2: point,
  y2: point,
  /** #rrggbb. A spotlight dims with black whatever its colour. */
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  strokeWidthPx: z.number().min(1).max(MAX_ANNOTATION_STROKE_PX),
  /**
   * The text in a step badge, such as "1" or "A" (up to 3 characters), or the keys of a
   * shortcut, such as "Ctrl + Shift + P" (see keyCaps).
   */
  label: z.string().max(MAX_KEYS_LABEL),
  /** A code callout's code, language, highlighted lines and look (see code.ts). */
  code: z
    .object({
      text: z.string().max(MAX_CODE_CHARS),
      language: z.enum(CODE_LANGUAGES),
      highlightLines: z.array(z.number().int().min(1).max(MAX_CODE_LINES)).max(MAX_CODE_LINES),
      theme: z.enum(CODE_THEMES),
      lineNumbers: z.boolean(),
    })
    .strict()
    .optional(),
  /** A lesson card's kind and text (see cards.ts). */
  card: z
    .object({
      kind: z.enum(CARD_KINDS),
      title: z.string().max(MAX_CARD_TITLE),
      items: z.array(z.string().max(MAX_CARD_ITEM)).max(MAX_CARD_ITEMS),
      answer: z
        .number()
        .int()
        .min(0)
        .max(MAX_CARD_ITEMS - 1)
        .nullable(),
    })
    .strict()
    .optional(),
};

export const GeneratedContentSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("caption"), text: z.string(), style: CaptionStyleSchema }).strict(),
  z
    .object({
      type: z.literal("text"),
      text: z.string(),
      style: CaptionStyleSchema,
      /** The full Text Style. Text made before Text Overlays existed has none. */
      textStyle: TextStyleV1Schema.optional(),
    })
    .strict(),
  z.object({ type: z.literal("chapter_marker"), title: z.string().min(1) }).strict(),
  z.object({ type: z.literal("emphasis"), label: z.string().min(1) }).strict(),
  z
    .object({
      /** Blurs everything below it inside `region`, to hide a face, a name, or a screen. */
      type: z.literal("blur"),
      shape: z.enum(["rectangle", "ellipse"]),
      region: CanvasRegionSchema,
      strengthPx: z.number().min(1).max(MAX_BLUR_STRENGTH_PX),
    })
    .strict(),
  z
    .object({
      /** An arrow, box, circle, highlight, spotlight, step badge, shortcut or click (see annotations.ts). */
      type: z.literal("annotation"),
      ...AnnotationFields,
    })
    .strict(),
  z
    .object({
      /** Enlarges part of everything below it (see zoom.ts), to show small detail. */
      type: z.literal("zoom"),
      ...ZoomFields,
    })
    .strict(),
]);

/** A Clip's colour correction. Each value runs from -100 to 100; 0 changes nothing. */
export const ColorAdjustmentsV1Schema = z
  .object({
    brightness: z.number().min(-100).max(100),
    contrast: z.number().min(-100).max(100),
    saturation: z.number().min(-100).max(100),
    /** Negative is cooler (bluer), positive warmer (more orange). */
    temperature: z.number().min(-100).max(100),
  })
  .strict();

export type ColorAdjustmentsV1 = z.infer<typeof ColorAdjustmentsV1Schema>;

/** Green screen: the backdrop colour made see-through (see chroma-key.ts). */
export const ChromaKeyV1Schema = z
  .object({
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    similarity: z.number().min(0).max(100),
    softness: z.number().min(0).max(100),
    spill: z.number().min(0).max(100),
  })
  .strict();

export type ChromaKeyV1 = z.infer<typeof ChromaKeyV1Schema>;

/** Longest LaTeX of one equation. */
export const MAX_EQUATION_LATEX = 2_000;

/** The LaTeX a picture of an equation was made from, so it can be edited. */
export const EquationV1Schema = z
  .object({
    latex: z.string().min(1).max(MAX_EQUATION_LATEX),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  })
  .strict();

export type EquationV1 = z.infer<typeof EquationV1Schema>;

export const ClipV1Schema = z
  .object({
    id: IdSchema,
    assetId: IdSchema.nullable(),
    timelineStartUs: TimeUsSchema,
    timelineDurationUs: PositiveIntegerSchema,
    sourceStartUs: TimeUsSchema,
    sourceDurationUs: PositiveIntegerSchema,
    transform: VisualTransformSchema.nullable(),
    /** Volume as a multiple of the source level; null for Clips without sound (images, text). */
    gain: z.number().nonnegative().finite().nullable(),
    /** Silenced without losing its volume. Clips made before muting existed have none: false. */
    muted: z.boolean().optional(),
    /** Sound fades in from silence over this long from the Clip's start. None: no fade. */
    fadeInUs: TimeUsSchema.optional(),
    /** Sound fades out to silence over this long before the Clip's end. None: no fade. */
    fadeOutUs: TimeUsSchema.optional(),
    generatedContent: GeneratedContentSchema.nullable(),
    /** 0 (invisible) to 1. Clips made before overlay opacity existed have none: 1. */
    opacity: z.number().min(0).max(1).optional(),
    /** Colour correction of a video or picture. None: its own colours. */
    color: ColorAdjustmentsV1Schema.optional(),
    /** Green screen: the backdrop colour of a video or picture made see-through. None: off. */
    chromaKey: ChromaKeyV1Schema.optional(),
    /** For a picture of a maths equation: the LaTeX it was made from. */
    equation: EquationV1Schema.optional(),
    /** In, Out, Emphasis and Keyframes of an overlay. None when absent. */
    animation: ClipAnimationV1Schema.nullable().optional(),
  })
  .strict();

export const TrackV1Schema = z
  .object({
    id: IdSchema,
    kind: TrackKindSchema,
    order: NonNegativeIntegerSchema,
    rippleEnabled: z.boolean(),
    clips: z.array(ClipV1Schema),
    /** Transitions on this Track. Tracks made before Transitions existed have none. */
    transitions: z.array(TransitionV1Schema).optional(),
  })
  .strict();

/** A point in a Clip's source picture: 0,0 is the top-left corner, 1,1 the bottom-right. */
export const SourcePointSchema = z
  .object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) })
  .strict();

/** A source range where reframing needs the Creator's attention. */
export const FlaggedRangeSchema = z
  .object({
    startUs: TimeUsSchema,
    endUs: TimeUsSchema,
    reason: z.enum(["subject_lost", "outside_safe_zone"]),
  })
  .strict()
  .refine(({ startUs, endUs }) => endUs > startUs, {
    message: "A flagged range must have endUs greater than startUs",
    path: ["endUs"],
  });

/**
 * Automatic reframing of one Clip (Requirement 6.6). The Creator designates the subject;
 * OpenCut follows it, sets the Clip's crop, and flags the source ranges where the
 * subject was lost or could not be kept inside the Safe Zone. Ranges are in source time
 * so they stay right when the Clip is trimmed or moved.
 */
export const ClipReframeV1Schema = z
  .object({
    subject: SourcePointSchema,
    /** Source time at which the subject was designated. */
    designatedAtSourceUs: TimeUsSchema,
    /** `tracked`: followed over time; `static`: one picture (an image) or no motion data. */
    method: z.enum(["tracked", "static"]),
    flaggedSourceRanges: z.array(FlaggedRangeSchema),
  })
  .strict();

/** Colours a Marker can have, for grouping (for example, chapters and things to fix). */
export const MarkerColorSchema = z.enum(["blue", "green", "yellow", "red", "purple"]);

/**
 * A named point on the Timeline, such as a chapter start or a note. Markers stay at their
 * time when Clips move.
 */
export const MarkerV1Schema = z
  .object({
    id: IdSchema,
    atUs: TimeUsSchema,
    /** May be empty: an unnamed marker. */
    label: z.string().max(200),
    color: MarkerColorSchema,
  })
  .strict();

export type MarkerV1 = z.infer<typeof MarkerV1Schema>;
export type MarkerColor = z.infer<typeof MarkerColorSchema>;

/**
 * Ducking: the sound of the music Tracks is lowered while anything else can be heard
 * (the lesson's own sound, a voice-over), with short fades, so speech stays clear.
 */
export const DuckingV1Schema = z
  .object({
    /** Audio Tracks holding music. Their sound is the one lowered. */
    musicTrackIds: z.array(IdSchema).min(1).max(64),
    /** Music level while others speak, as a multiple of its own volume: 0.25 is 25%. */
    level: z.number().min(0).max(1),
    /** How long the music takes to go down before speech, and back up after it. */
    fadeUs: z.number().int().min(0).max(2_000_000),
  })
  .strict();

export type DuckingV1 = z.infer<typeof DuckingV1Schema>;

export const TimelineVariantV1Schema = z
  .object({
    id: IdSchema,
    derivedFromVariantId: IdSchema.nullable(),
    /** Shown in the variant list. Projects made before variants had names have none. */
    name: z.string().min(1).max(80).optional(),
    aspectRatio: AspectRatioSchema,
    durationUs: TimeUsSchema,
    tracks: z.array(TrackV1Schema),
    safeZonePreset: SafeZonePresetSchema,
    /** Lowering of music under speech. None: music plays at its own volume. */
    ducking: DuckingV1Schema.optional(),
    /** Markers of this version, in any order. Versions made before markers have none. */
    markers: z.array(MarkerV1Schema).max(1_000).optional(),
    /** Reframing by Clip ID. Projects made before reframing have none. */
    reframes: z.record(IdSchema, ClipReframeV1Schema).optional(),
  })
  .strict();

export type SourceAssetV1 = z.infer<typeof SourceAssetV1Schema>;
export type ClipV1 = z.infer<typeof ClipV1Schema>;
export type TrackV1 = z.infer<typeof TrackV1Schema>;
export type TimelineVariantV1 = z.infer<typeof TimelineVariantV1Schema>;
export type ClipReframeV1 = z.infer<typeof ClipReframeV1Schema>;
export type SourcePoint = z.infer<typeof SourcePointSchema>;
export type FlaggedRange = z.infer<typeof FlaggedRangeSchema>;
export type VisualTransform = z.infer<typeof VisualTransformSchema>;

export type AspectRatio = z.infer<typeof AspectRatioSchema>;
export type SafeZonePreset = z.infer<typeof SafeZonePresetSchema>;

/** The Timeline's canvas for each aspect ratio, in pixels. */
export const CANVAS_SIZES: Readonly<
  Record<AspectRatio, { readonly width: number; readonly height: number }>
> = {
  "16:9": { width: 1920, height: 1080 },
  "9:16": { width: 1080, height: 1920 },
  "1:1": { width: 1080, height: 1080 },
  "4:5": { width: 1080, height: 1350 },
};

/** The Safe Zone a version of each aspect ratio uses. */
export function safeZonePresetFor(aspectRatio: AspectRatio): SafeZonePreset {
  return aspectRatio === "16:9" ? "youtube" : aspectRatio === "9:16" ? "tiktok" : "instagram";
}
