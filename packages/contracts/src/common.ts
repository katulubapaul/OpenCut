import { z } from "zod";

export const CONTRACT_SCHEMA_VERSION = 1 as const;
export const ContractSchemaVersionSchema = z.literal(CONTRACT_SCHEMA_VERSION);

export const IdSchema = z.string().min(1).max(256);
export const IsoDateTimeSchema = z.string().datetime({ offset: true });
export const NonNegativeIntegerSchema = z.number().int().nonnegative().safe();
export const PositiveIntegerSchema = z.number().int().positive().safe();
export const TimeUsSchema = NonNegativeIntegerSchema;
export const ProjectRevisionSchema = NonNegativeIntegerSchema;

export const TimeRangeSchema = z
  .object({
    startUs: TimeUsSchema,
    endUs: TimeUsSchema,
  })
  .strict()
  .refine(({ startUs, endUs }) => endUs > startUs, {
    message: "A half-open time range must have endUs greater than startUs",
    path: ["endUs"],
  });

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().finite(),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(JsonValueSchema),
  ]),
);

export const StructuredErrorSchema = z
  .object({
    code: z.string().min(1),
    message: z.string().min(1),
    details: JsonValueSchema.nullable(),
    currentRevision: ProjectRevisionSchema.nullable(),
  })
  .strict();

export type TimeRange = z.infer<typeof TimeRangeSchema>;
export type StructuredError = z.infer<typeof StructuredErrorSchema>;
