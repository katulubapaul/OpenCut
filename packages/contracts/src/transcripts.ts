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
