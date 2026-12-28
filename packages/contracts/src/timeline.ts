import { z } from "zod";

import {
  IdSchema,
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  TimeUsSchema,
} from "./common.js";

export const AspectRatioSchema = z.enum(["16:9", "9:16"]);
export const SafeZonePresetSchema = z.enum(["youtube", "tiktok"]);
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

export const GeneratedContentSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("caption"), text: z.string(), style: CaptionStyleSchema }).strict(),
  z.object({ type: z.literal("text"), text: z.string(), style: CaptionStyleSchema }).strict(),
  z.object({ type: z.literal("chapter_marker"), title: z.string().min(1) }).strict(),
  z.object({ type: z.literal("emphasis"), label: z.string().min(1) }).strict(),
]);

export const ClipV1Schema = z
  .object({
    id: IdSchema,
    assetId: IdSchema.nullable(),
    timelineStartUs: TimeUsSchema,
    timelineDurationUs: PositiveIntegerSchema,
    sourceStartUs: TimeUsSchema,
    sourceDurationUs: PositiveIntegerSchema,
    transform: VisualTransformSchema.nullable(),
    gain: z.number().nonnegative().finite().nullable(),
    generatedContent: GeneratedContentSchema.nullable(),
  })
  .strict();

export const TrackV1Schema = z
  .object({
    id: IdSchema,
    kind: TrackKindSchema,
    order: NonNegativeIntegerSchema,
    rippleEnabled: z.boolean(),
    clips: z.array(ClipV1Schema),
  })
  .strict();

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
  })
  .strict();

export type SourceAssetV1 = z.infer<typeof SourceAssetV1Schema>;
export type ClipV1 = z.infer<typeof ClipV1Schema>;
export type TrackV1 = z.infer<typeof TrackV1Schema>;
export type TimelineVariantV1 = z.infer<typeof TimelineVariantV1Schema>;
