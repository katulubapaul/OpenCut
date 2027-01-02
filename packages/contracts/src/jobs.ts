import { z } from "zod";
import { ExportPresetIdSchema } from "./timeline.js";

import {
  ContractSchemaVersionSchema,
  IdSchema,
  IsoDateTimeSchema,
  NonNegativeIntegerSchema,
  PositiveIntegerSchema,
  ProjectRevisionSchema,
  TimeRangeSchema,
  TimeUsSchema,
} from "./common.js";

export const JobProgressV1Schema = z
  .object({
    percent: z.number().min(0).max(100),
    phase: z.string().min(1),
    processedDurationUs: TimeUsSchema.nullable(),
    estimatedCompletionAt: IsoDateTimeSchema.nullable(),
  })
  .strict();

export const MediaJobOperationSchema = z.enum([
  "probe",
  "proxy",
  "thumbnail",
  "waveform",
  "audio_extraction",
  "transcription",
]);

export const MediaJobStatusSchema = z.enum([
  "queued",
  "running",
  "completed",
  "failed",
  "cancelled",
]);

/**
 * A file produced by a completed media job: Proxy Media, a thumbnail, a waveform peaks
 * file, or extracted audio. `uri` is a file: URI inside the project's proxy or temporary
 * root. Source Assets are never outputs.
 */
export const MediaJobOutputV1Schema = z
  .object({
    uri: z.string().min(1),
    mimeType: z.string().min(1),
    sizeBytes: NonNegativeIntegerSchema,
    width: PositiveIntegerSchema.nullable(),
    height: PositiveIntegerSchema.nullable(),
    durationUs: TimeUsSchema.nullable(),
  })
  .strict();

export const MediaJobV1Schema = z
  .object({
    schemaVersion: ContractSchemaVersionSchema,
    kind: z.literal("media"),
    id: IdSchema,
    projectId: IdSchema,
    assetId: IdSchema,
    operation: MediaJobOperationSchema,
    status: MediaJobStatusSchema,
    progress: JobProgressV1Schema,
    /** Attempts started so far, including automatic and manual retries. */
    attempt: NonNegativeIntegerSchema,
    /** Attempts allowed before the job fails. A manual retry raises the limit. */
    maxAttempts: PositiveIntegerSchema,
    /** Code of the latest failure. Kept on a queued job that is waiting to retry. */
    errorCode: z.string().min(1).nullable(),
    /** Redacted, plain-language explanation of `errorCode`. */
    errorMessage: z.string().min(1).nullable(),
    output: MediaJobOutputV1Schema.nullable(),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
    /** When a queued job waiting to retry becomes runnable again. */
    nextAttemptAt: IsoDateTimeSchema.nullable(),
  })
  .strict();

export const RenderJobV1Schema = z
  .object({
    schemaVersion: ContractSchemaVersionSchema,
    kind: z.literal("render"),
    id: IdSchema,
    projectId: IdSchema,
    projectRevision: ProjectRevisionSchema,
    variantId: IdSchema,
    preset: ExportPresetIdSchema,
    status: z.enum([
      "queued",
      "preparing",
      "rendering",
      "verifying",
      "completed",
      "failed",
      "cancelled",
    ]),
    progress: JobProgressV1Schema,
    /** Name of the MP4 (or the PNG of a still) in the project's export folder. */
    fileName: z.string().min(1).max(160),
    /** Length of the Timeline part that is rendered. */
    durationUs: TimeUsSchema,
    /**
     * For a still: the Timeline time of the frame saved as a PNG picture. Absent or null
     * for a video.
     */
    stillAtUs: TimeUsSchema.nullable().optional(),
    /** False when captions were left out of the picture. Absent: they are burned in. */
    burnCaptions: z.boolean().optional(),
    /** For a part of the version (a chapter exported as a short): its Timeline range. */
    range: TimeRangeSchema.optional(),
    /** file: URI of the finished file; set only when completed. */
    outputUri: z.string().min(1).nullable(),
    outputSizeBytes: NonNegativeIntegerSchema.nullable(),
    errorCode: z.string().min(1).nullable(),
    /** Plain-language, redacted explanation of `errorCode`, saying what to do. */
    errorMessage: z.string().min(1).nullable(),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
  })
  .strict();

export const JobV1Schema = z.discriminatedUnion("kind", [MediaJobV1Schema, RenderJobV1Schema]);

export type JobProgressV1 = z.infer<typeof JobProgressV1Schema>;
export type MediaJobOperation = z.infer<typeof MediaJobOperationSchema>;
export type MediaJobStatus = z.infer<typeof MediaJobStatusSchema>;
export type MediaJobOutputV1 = z.infer<typeof MediaJobOutputV1Schema>;
export type MediaJobV1 = z.infer<typeof MediaJobV1Schema>;
export type RenderJobV1 = z.infer<typeof RenderJobV1Schema>;
export type JobV1 = z.infer<typeof JobV1Schema>;
