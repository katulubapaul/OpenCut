import { isAbsolute } from "node:path";

import { RenderGraphSchema } from "@opencut/render-graph";
import { z } from "zod";

/*
 * Messages between the local service (host) and one Render Worker process. Each worker
 * runs exactly one Render Job:
 *
 *   host -> worker   run        (once, right after the fork)
 *   host -> worker   cancel     (any time; the worker stops FFmpeg and cleans up)
 *   worker -> host   progress   (zero or more)
 *   worker -> host   completed | failed | cancelled   (exactly one, then it exits)
 *
 * Both sides validate every message. The worker re-validates the graph and re-checks
 * every path against the project's folders before running anything.
 */

export const RENDER_WORKER_PROTOCOL_VERSION = 1 as const;

const AbsolutePath = z
  .string()
  .min(1)
  .max(32_767)
  .refine((value) => !value.includes("\0") && isAbsolute(value), {
    message: "Expected an absolute path",
  });

export const RenderWorkerJobSchema = z
  .object({
    protocolVersion: z.literal(RENDER_WORKER_PROTOCOL_VERSION),
    jobId: z.string().min(1).max(256),
    projectId: z.string().min(1).max(256),
    graph: RenderGraphSchema,
    directories: z
      .object({
        projectRoot: AbsolutePath,
        temporaryRoot: AbsolutePath,
        renderOutputRoot: AbsolutePath,
      })
      .strict(),
    mediaRoots: z.array(AbsolutePath),
    /** Scratch folder inside the temporary root, removed when the job ends. */
    workDirectory: AbsolutePath,
    timeoutMs: z.number().int().positive(),
  })
  .strict();

export const RenderWorkerToolsSchema = z
  .object({ ffmpegPath: AbsolutePath.nullable(), ffprobePath: AbsolutePath.nullable() })
  .strict();

export const HostToRenderWorkerSchema = z.discriminatedUnion("type", [
  z
    .object({ type: z.literal("run"), job: RenderWorkerJobSchema, tools: RenderWorkerToolsSchema })
    .strict(),
  z.object({ type: z.literal("cancel") }).strict(),
]);

export const RenderPhaseSchema = z.enum(["preparing", "rendering", "verifying"]);

export const RenderWorkerProgressSchema = z
  .object({
    phase: RenderPhaseSchema,
    percent: z.number().min(0).max(100),
    processedDurationUs: z.number().int().nonnegative().nullable(),
  })
  .strict();

export const RenderWorkerErrorSchema = z
  .object({ code: z.string().min(1).max(128), message: z.string().min(1).max(2_048) })
  .strict();

export const RenderOutputSchema = z
  .object({
    path: AbsolutePath,
    sizeBytes: z.number().int().nonnegative(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    durationUs: z.number().int().nonnegative(),
  })
  .strict();

export const RenderWorkerToHostSchema = z.discriminatedUnion("type", [
  z
    .object({
      type: z.literal("progress"),
      jobId: z.string(),
      progress: RenderWorkerProgressSchema,
    })
    .strict(),
  z
    .object({ type: z.literal("completed"), jobId: z.string(), output: RenderOutputSchema })
    .strict(),
  z
    .object({ type: z.literal("failed"), jobId: z.string(), error: RenderWorkerErrorSchema })
    .strict(),
  z.object({ type: z.literal("cancelled"), jobId: z.string() }).strict(),
]);

export type RenderWorkerJob = z.infer<typeof RenderWorkerJobSchema>;
export type RenderWorkerTools = z.infer<typeof RenderWorkerToolsSchema>;
export type HostToRenderWorker = z.infer<typeof HostToRenderWorkerSchema>;
export type RenderPhase = z.infer<typeof RenderPhaseSchema>;
export type RenderWorkerProgress = z.infer<typeof RenderWorkerProgressSchema>;
export type RenderWorkerError = z.infer<typeof RenderWorkerErrorSchema>;
export type RenderOutput = z.infer<typeof RenderOutputSchema>;
export type RenderWorkerToHost = z.infer<typeof RenderWorkerToHostSchema>;
