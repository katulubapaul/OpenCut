import { z } from "zod";

import {
  CONTRACT_SCHEMA_VERSION,
  ContractSchemaVersionSchema,
  IdSchema,
  TimeRangeSchema,
  TimeUsSchema,
} from "./common.js";

export const TranscriptWordV1Schema = z
  .object({
    id: IdSchema,
    text: z.string().min(1),
    startUs: TimeUsSchema,
    endUs: TimeUsSchema,
    confidence: z.number().min(0).max(1).nullable(),
  })
  .strict()
  .refine(({ startUs, endUs }) => endUs > startUs, {
    message: "Transcript word endUs must be greater than startUs",
    path: ["endUs"],
  });

export const TranscriptSegmentV1Schema = z
  .object({
    id: IdSchema,
    text: z.string(),
    startUs: TimeUsSchema,
    endUs: TimeUsSchema,
    words: z.array(TranscriptWordV1Schema),
  })
  .strict()
  .refine(({ startUs, endUs }) => endUs > startUs, {
    message: "Transcript segment endUs must be greater than startUs",
    path: ["endUs"],
  });

export const TranscriptV1Schema = z
  .object({
    schemaVersion: ContractSchemaVersionSchema,
    id: IdSchema,
    assetId: IdSchema,
    language: z.string().min(1),
    status: z.enum(["pending", "processing", "partial", "completed", "failed"]),
    segments: z.array(TranscriptSegmentV1Schema),
    failedRanges: z.array(TimeRangeSchema),
  })
  .strict();

export const createEmptyTranscriptV1 = (id: string, assetId: string, language: string) =>
  TranscriptV1Schema.parse({
    schemaVersion: CONTRACT_SCHEMA_VERSION,
    id,
    assetId,
    language,
    status: "pending",
    segments: [],
    failedRanges: [],
  });

export type TranscriptWordV1 = z.infer<typeof TranscriptWordV1Schema>;
export type TranscriptSegmentV1 = z.infer<typeof TranscriptSegmentV1Schema>;
export type TranscriptV1 = z.infer<typeof TranscriptV1Schema>;

/*
 * Transcription operations. Audio leaves this computer only for a Creator-initiated
 * transcription with a consent record that names the provider, its destination, the
 * content categories, and the exact asset ranges. A consent record is used once.
 */

export const TranscriptionContentCategorySchema = z.enum(["audio"]);

export const TranscriptionProviderInfoV1Schema = z
  .object({
    id: IdSchema,
    name: z.string().min(1),
    /** Where content goes, shown to the Creator, e.g. "api.example.com" or "This computer". */
    destination: z.string().min(1),
    location: z.enum(["local", "remote"]),
    contentCategories: z.array(TranscriptionContentCategorySchema).min(1),
    supportsWordTiming: z.boolean(),
    /** Languages the provider accepts, as BCP 47 tags. */
    languages: z.array(z.string().min(1)).min(1),
  })
  .strict();

export const TranscriptionConsentV1Schema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    providerId: IdSchema,
    destination: z.string().min(1),
    contentCategories: z.array(TranscriptionContentCategorySchema).min(1),
    assetId: IdSchema,
    /** Source-time ranges that may be sent, normalized: sorted, merged, within the asset. */
    ranges: z.array(TimeRangeSchema).min(1),
    createdAt: z.string().datetime({ offset: true }),
    /** The transcription that used this consent, once used. */
    usedByTranscriptionId: IdSchema.nullable(),
  })
  .strict();

export const TranscriptionFailedRangeV1Schema = z
  .object({
    range: TimeRangeSchema,
    code: z.string().min(1),
    /** Redacted, plain-language reason. */
    message: z.string().min(1),
  })
  .strict();

export const TranscriptionStatusSchema = z.enum([
  "queued",
  "extracting_audio",
  "transcribing",
  "completed",
  "partial",
  "failed",
]);

export const TranscriptionV1Schema = z
  .object({
    schemaVersion: ContractSchemaVersionSchema,
    id: IdSchema,
    projectId: IdSchema,
    assetId: IdSchema,
    transcriptId: IdSchema,
    providerId: IdSchema,
    consentRecordId: IdSchema,
    language: z.string().min(1),
    status: TranscriptionStatusSchema,
    ranges: z.array(TimeRangeSchema).min(1),
    /** Ranges transcribed so far. */
    completedRanges: z.array(TimeRangeSchema),
    failedRanges: z.array(TranscriptionFailedRangeV1Schema),
    /** Set when the whole operation failed before any range was attempted. */
    errorCode: z.string().min(1).nullable(),
    errorMessage: z.string().min(1).nullable(),
    createdAt: z.string().datetime({ offset: true }),
    updatedAt: z.string().datetime({ offset: true }),
  })
  .strict();

export type TranscriptionProviderInfoV1 = z.infer<typeof TranscriptionProviderInfoV1Schema>;
export type TranscriptionConsentV1 = z.infer<typeof TranscriptionConsentV1Schema>;
export type TranscriptionFailedRangeV1 = z.infer<typeof TranscriptionFailedRangeV1Schema>;
export type TranscriptionStatus = z.infer<typeof TranscriptionStatusSchema>;
export type TranscriptionV1 = z.infer<typeof TranscriptionV1Schema>;
