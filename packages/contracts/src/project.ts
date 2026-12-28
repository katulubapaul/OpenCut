import { z } from "zod";

import {
  ContractSchemaVersionSchema,
  IdSchema,
  NonNegativeIntegerSchema,
  ProjectRevisionSchema,
} from "./common.js";
import { HistoryEntryV1Schema } from "./commands.js";
import { TimelineVariantV1Schema, SourceAssetV1Schema } from "./timeline.js";
import { TranscriptV1Schema } from "./transcripts.js";

export const ProjectSettingsV1Schema = z
  .object({
    autosaveInactivityMs: z.number().int().positive().safe(),
    previewQuality: z.enum(["full", "half", "quarter"]),
  })
  .strict();

export const HistoryCursorV1Schema = z
  .object({
    cursor: NonNegativeIntegerSchema,
    entries: z.array(HistoryEntryV1Schema),
  })
  .strict()
  .refine(({ cursor, entries }) => cursor <= entries.length, {
    message: "History cursor cannot exceed the number of entries",
    path: ["cursor"],
  });

export const ProjectSnapshotV1Schema = z
  .object({
    schemaVersion: ContractSchemaVersionSchema,
    projectId: IdSchema,
    revision: ProjectRevisionSchema,
    name: z.string().min(1).max(512),
    settings: ProjectSettingsV1Schema,
    assets: z.record(IdSchema, SourceAssetV1Schema),
    transcripts: z.record(IdSchema, TranscriptV1Schema),
    variants: z.record(IdSchema, TimelineVariantV1Schema),
    activeVariantId: IdSchema,
    history: HistoryCursorV1Schema,
  })
  .strict();

export type ProjectSettingsV1 = z.infer<typeof ProjectSettingsV1Schema>;
export type ProjectSnapshotV1 = z.infer<typeof ProjectSnapshotV1Schema>;
