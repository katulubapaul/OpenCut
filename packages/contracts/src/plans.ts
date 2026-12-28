import { z } from "zod";

import {
  ContractSchemaVersionSchema,
  IdSchema,
  IsoDateTimeSchema,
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

/** A proposal from the AI provider that was not usable and is not in the plan. */
export const OmittedPlanItemV1Schema = z
  .object({
    /** Position in the provider's answer. */
    index: z.number().int().nonnegative(),
    code: z.string().min(1),
    /** Plain-language reason; never provider text. */
    message: z.string().min(1),
  })
  .strict();

/**
 * An advisory suggestion that cannot change the Project, such as footage to look for. It
 * is shown with the plan and has no approval state.
 */
export const PlanSuggestionV1Schema = z
  .object({
    kind: z.literal("b_roll"),
    range: TimeRangeSchema,
    query: z.string().min(1).max(120),
    reason: z.string().min(1).max(500),
  })
  .strict();

export const EditPlanV1Schema = z
  .object({
    schemaVersion: ContractSchemaVersionSchema,
    id: IdSchema,
    projectId: IdSchema,
    request: z.string().min(1),
    /**
     * `draft` while the provider is working; `failed` when no plan could be made (see
     * `error`); the other states follow decisions on the items.
     */
    status: z.enum(["draft", "ready", "partially_applied", "applied", "cancelled", "failed"]),
    /** Project revision the plan was made for. */
    baseRevision: ProjectRevisionSchema,
    items: z.array(EditPlanItemV1Schema),
    omittedItems: z.array(OmittedPlanItemV1Schema),
    suggestions: z.array(PlanSuggestionV1Schema).default([]),
    error: z
      .object({ code: z.string().min(1), message: z.string().min(1) })
      .strict()
      .nullable(),
    disclosureRecordId: IdSchema,
    providerMetadata: RedactedProviderMetadataV1Schema,
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
  })
  .strict();

/** What an AI request may send, shown to the Creator before the first transfer. */
export const AiContentCategorySchema = z.enum(["project_structure", "transcript"]);

export const AiProviderInfoV1Schema = z
  .object({
    id: IdSchema,
    name: z.string().min(1),
    destination: z.string().min(1),
    location: z.enum(["local", "remote"]),
    contentCategories: z.array(AiContentCategorySchema).min(1),
  })
  .strict();

/** The Creator's approval to send this context to this provider for one plan. */
export const AiDisclosureV1Schema = z
  .object({
    id: IdSchema,
    projectId: IdSchema,
    providerId: IdSchema,
    destination: z.string().min(1),
    contentCategories: z.array(AiContentCategorySchema).min(1),
    /** Timeline ranges whose transcript is sent. Empty: the whole Timeline. */
    selectedRanges: z.array(TimeRangeSchema),
    /** Exactly what would be sent, so the Creator can inspect it. */
    contextPreview: z.string(),
    createdAt: IsoDateTimeSchema,
    usedByPlanId: IdSchema.nullable(),
  })
  .strict();

export type EditPlanItemV1 = z.infer<typeof EditPlanItemV1Schema>;
export type EditPlanV1 = z.infer<typeof EditPlanV1Schema>;
export type PlanSuggestionV1 = z.infer<typeof PlanSuggestionV1Schema>;
export type OmittedPlanItemV1 = z.infer<typeof OmittedPlanItemV1Schema>;
export type AiContentCategory = z.infer<typeof AiContentCategorySchema>;
export type AiProviderInfoV1 = z.infer<typeof AiProviderInfoV1Schema>;
export type AiDisclosureV1 = z.infer<typeof AiDisclosureV1Schema>;
