import { z } from "zod";

import { ContractSchemaVersionSchema, IdSchema, JsonValueSchema } from "./common.js";

export const ToolRiskSchema = z.enum([
  "read_only",
  "external_write",
  "upload",
  "purchase",
  "publish",
]);

export const ToolCallStatusSchema = z.enum([
  "proposed",
  "awaiting_approval",
  "approved",
  "denied",
  "running",
  "succeeded",
  "failed",
  "cancelled",
]);

export const McpToolDescriptorV1Schema = z
  .object({
    serverId: IdSchema,
    name: z.string().min(1),
    purpose: z.string().min(1),
    inputSchema: JsonValueSchema,
  })
  .strict();

export const ToolCallRecordV1Schema = z
  .object({
    schemaVersion: ContractSchemaVersionSchema,
    id: IdSchema,
    projectId: IdSchema,
    serverId: IdSchema,
    toolName: z.string().min(1),
    purpose: z.string().min(1),
    redactedInputs: JsonValueSchema,
    risk: ToolRiskSchema,
    status: ToolCallStatusSchema,
    dependentPlanItemIds: z.array(IdSchema),
    failureCode: z.string().min(1).nullable(),
  })
  .strict();

export type ToolRisk = z.infer<typeof ToolRiskSchema>;
export type ToolCallStatus = z.infer<typeof ToolCallStatusSchema>;
export type McpToolDescriptorV1 = z.infer<typeof McpToolDescriptorV1Schema>;
export type ToolCallRecordV1 = z.infer<typeof ToolCallRecordV1Schema>;
