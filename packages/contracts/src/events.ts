import { z } from "zod";

import {
  ContractSchemaVersionSchema,
  IdSchema,
  IsoDateTimeSchema,
  ProjectRevisionSchema,
} from "./common.js";
import { JobV1Schema } from "./jobs.js";
import { ToolCallRecordV1Schema } from "./mcp.js";
import { EditPlanV1Schema } from "./plans.js";
import { TranscriptionV1Schema } from "./transcripts.js";

const eventMetadata = {
  schemaVersion: ContractSchemaVersionSchema,
  eventId: IdSchema,
  projectId: IdSchema,
  occurredAt: IsoDateTimeSchema,
};

export const ProjectRevisionEventV1Schema = z
  .object({
    ...eventMetadata,
    type: z.literal("project.revision_changed"),
    payload: z
      .object({
        revision: ProjectRevisionSchema,
        commandId: IdSchema,
      })
      .strict(),
  })
  .strict();

export const PreviewInvalidatedEventV1Schema = z
  .object({
    ...eventMetadata,
    type: z.literal("preview.invalidated"),
    payload: z
      .object({
        variantId: IdSchema,
        reasons: z.array(z.string().min(1)).min(1),
      })
      .strict(),
  })
  .strict();

export const EditPlanEventV1Schema = z
  .object({
    ...eventMetadata,
    type: z.literal("ai.plan_changed"),
    payload: EditPlanV1Schema,
  })
  .strict();

export const ToolCallEventV1Schema = z
  .object({
    ...eventMetadata,
    type: z.literal("mcp.tool_call_changed"),
    payload: ToolCallRecordV1Schema,
  })
  .strict();

export const JobEventV1Schema = z
  .object({
    ...eventMetadata,
    type: z.literal("job.changed"),
    payload: JobV1Schema,
  })
  .strict();

export const TranscriptionEventV1Schema = z
  .object({
    ...eventMetadata,
    type: z.literal("transcription.changed"),
    payload: TranscriptionV1Schema,
  })
  .strict();

export const AutosaveEventV1Schema = z
  .object({
    ...eventMetadata,
    type: z.literal("project.autosave_changed"),
    payload: z
      .object({
        status: z.enum(["pending", "saving", "saved", "failed"]),
        snapshotId: IdSchema.nullable(),
        failureCode: z.string().min(1).nullable(),
      })
      .strict(),
  })
  .strict();

/** Crash-recovery offer state of one project, published when an offer is made or resolved. */
export const RecoveryEventV1Schema = z
  .object({
    ...eventMetadata,
    type: z.literal("project.recovery_changed"),
    payload: z
      .object({
        status: z.enum(["offered", "accepted", "dismissed"]),
        kind: z.enum(["review", "restore"]),
        revision: ProjectRevisionSchema.nullable(),
      })
      .strict(),
  })
  .strict();

export const WebSocketEventV1Schema = z.discriminatedUnion("type", [
  ProjectRevisionEventV1Schema,
  PreviewInvalidatedEventV1Schema,
  EditPlanEventV1Schema,
  ToolCallEventV1Schema,
  JobEventV1Schema,
  TranscriptionEventV1Schema,
  AutosaveEventV1Schema,
  RecoveryEventV1Schema,
]);

export type WebSocketEventV1 = z.infer<typeof WebSocketEventV1Schema>;
