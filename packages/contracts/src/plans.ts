import { z } from "zod";

import {
  ContractSchemaVersionSchema,
  IdSchema,
  JsonValueSchema,
  ProjectRevisionSchema,
  TimeRangeSchema,
} from "./common.js";
import { EditCommandV1Schema } from "./commands.js";

export const PlanItemDecisionSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  "applied",
  "stale",
]);

export const EditPlanItemV1Schema = z
  .object({
    id: IdSchema,
    summary: z.string().min(1),
    reason: z.string().min(1),
    affectedRange: TimeRangeSchema.nullable(),
    command: EditCommandV1Schema,
    preconditionRevision: ProjectRevisionSchema,
    decision: PlanItemDecisionSchema,
  })
  .strict();

export const RedactedProviderMetadataV1Schema = z
  .object({
    provider: z.string().min(1),
    model: z.string().min(1).nullable(),
    requestId: z.string().min(1).nullable(),
    details: JsonValueSchema,
  })
  .strict();

export const EditPlanV1Schema = z
  .object({
    schemaVersion: ContractSchemaVersionSchema,
    id: IdSchema,
    projectId: IdSchema,
    request: z.string().min(1),
    status: z.enum(["draft", "ready", "partially_applied", "applied", "cancelled"]),
    items: z.array(EditPlanItemV1Schema),
    providerMetadata: RedactedProviderMetadataV1Schema,
  })
  .strict();

export type EditPlanItemV1 = z.infer<typeof EditPlanItemV1Schema>;
export type EditPlanV1 = z.infer<typeof EditPlanV1Schema>;
