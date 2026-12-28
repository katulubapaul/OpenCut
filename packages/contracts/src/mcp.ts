import { z } from "zod";

import {
  ContractSchemaVersionSchema,
  IdSchema,
  IsoDateTimeSchema,
  JsonValueSchema,
} from "./common.js";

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

/** Behavior hints a server declares for a tool. Untrusted; used only as one risk input. */
export const McpToolHintsV1Schema = z
  .object({
    readOnly: z.boolean().nullable(),
    destructive: z.boolean().nullable(),
    idempotent: z.boolean().nullable(),
    openWorld: z.boolean().nullable(),
  })
  .strict();

export const McpToolDescriptorV1Schema = z
  .object({
    serverId: IdSchema,
    name: z.string().min(1),
    purpose: z.string().min(1),
    inputSchema: JsonValueSchema,
    hints: McpToolHintsV1Schema,
  })
  .strict();

/** A reference to a Credential in the secret store. Never the Credential itself. */
export const SecretRefSchema = z.string().regex(/^secret:[A-Za-z0-9_-]{1,128}$/);
export const EnvNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
export const HeaderNameSchema = z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/);

/** A local MCP Server started as a child process and spoken to over stdin and stdout. */
export const McpStdioTransportV1Schema = z
  .object({
    type: z.literal("stdio"),
    /** Absolute path of the executable. Started without a shell. */
    command: z.string().min(1).max(4_096),
    args: z.array(z.string().max(4_096)).max(100),
    cwd: z.string().min(1).max(4_096).nullable(),
    /** Plain, non-secret environment variables. */
    env: z.record(EnvNameSchema, z.string().max(4_096)),
    /** Environment variables filled from the secret store when connecting. */
    secretEnv: z.record(EnvNameSchema, SecretRefSchema),
  })
  .strict();

/** A remote MCP Server reached over HTTPS (plain HTTP only on this computer). */
export const McpHttpTransportV1Schema = z
  .object({
    type: z.literal("http"),
    url: z.string().url().max(2_048),
    headers: z.record(HeaderNameSchema, z.string().max(4_096)),
    /** Headers filled from the secret store when connecting, such as Authorization. */
    secretHeaders: z.record(HeaderNameSchema, SecretRefSchema),
  })
  .strict();

export const McpTransportV1Schema = z.discriminatedUnion("type", [
  McpStdioTransportV1Schema,
  McpHttpTransportV1Schema,
]);

export const McpConnectionStatusSchema = z.enum([
  "disconnected",
  "connecting",
  "connected",
  "failed",
]);

export const McpServerV1Schema = z
  .object({
    schemaVersion: ContractSchemaVersionSchema,
    id: IdSchema,
    name: z.string().min(1).max(120),
    transport: McpTransportV1Schema,
    /** Where tool inputs go, shown before consent: "This computer (<command>)" or a host. */
    destination: z.string().min(1),
    location: z.enum(["local", "remote"]),
    /** Tools from the latest successful discovery. */
    tools: z.array(McpToolDescriptorV1Schema),
    toolsDiscoveredAt: IsoDateTimeSchema.nullable(),
    lastError: z
      .object({ code: z.string().min(1), message: z.string().min(1) })
      .strict()
      .nullable(),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
  })
  .strict();

/** A server as seen by one Project: MCP access is off until the Creator consents. */
export const McpProjectServerV1Schema = z
  .object({
    server: McpServerV1Schema,
    consent: z.enum(["not_granted", "granted", "revoked"]),
    consentDecidedAt: IsoDateTimeSchema.nullable(),
    connection: McpConnectionStatusSchema,
  })
  .strict();

/**
 * One Tool Call. Inputs that contain a Credential are refused at proposal time, so
 * `redactedInputs` holds no Credential and is exactly what is sent when the call runs.
 */
export const ToolCallRecordV1Schema = z
  .object({
    schemaVersion: ContractSchemaVersionSchema,
    id: IdSchema,
    projectId: IdSchema,
    serverId: IdSchema,
    /** Server name and destination when the call was proposed, kept for the history. */
    serverName: z.string().min(1),
    destination: z.string().min(1),
    toolName: z.string().min(1),
    purpose: z.string().min(1),
    redactedInputs: JsonValueSchema,
    risk: ToolRiskSchema,
    /** Plain-language reason for the risk level. */
    riskReason: z.string().min(1),
    status: ToolCallStatusSchema,
    /** The Edit Plan whose items wait for this call, if any. */
    planId: IdSchema.nullable(),
    dependentPlanItemIds: z.array(IdSchema),
    /** Redacted, size-limited tool result after success. Untrusted data. */
    result: JsonValueSchema.nullable(),
    failureCode: z.string().min(1).nullable(),
    /** Fixed, plain-language failure text; never server text. */
    failureMessage: z.string().min(1).nullable(),
    createdAt: IsoDateTimeSchema,
    updatedAt: IsoDateTimeSchema,
  })
  .strict();

/** Tool Call states with no further transitions. */
export const TERMINAL_TOOL_CALL_STATUSES: readonly ToolCallStatus[] = [
  "denied",
  "succeeded",
  "failed",
  "cancelled",
];

export type ToolRisk = z.infer<typeof ToolRiskSchema>;
export type ToolCallStatus = z.infer<typeof ToolCallStatusSchema>;
export type McpToolDescriptorV1 = z.infer<typeof McpToolDescriptorV1Schema>;
export type ToolCallRecordV1 = z.infer<typeof ToolCallRecordV1Schema>;
export type McpToolHintsV1 = z.infer<typeof McpToolHintsV1Schema>;
export type McpTransportV1 = z.infer<typeof McpTransportV1Schema>;
export type McpStdioTransportV1 = z.infer<typeof McpStdioTransportV1Schema>;
export type McpHttpTransportV1 = z.infer<typeof McpHttpTransportV1Schema>;
export type McpConnectionStatus = z.infer<typeof McpConnectionStatusSchema>;
export type McpServerV1 = z.infer<typeof McpServerV1Schema>;
export type McpProjectServerV1 = z.infer<typeof McpProjectServerV1Schema>;
