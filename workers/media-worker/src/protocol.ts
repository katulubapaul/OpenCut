import { isAbsolute } from "node:path";

import {
  IdSchema,
  JsonValueSchema,
  MediaJobOutputV1Schema,
  PositiveIntegerSchema,
  TimeUsSchema,
} from "@opencut/contracts";
import { z } from "zod";

/*
 * The typed message protocol between the local service (host) and one media worker
 * process. Each worker process runs exactly one job:
 *
 *   host -> worker   run       (once, immediately after the fork)
 *   host -> worker   cancel    (any time; the worker stops FFmpeg and cleans up)
 *   worker -> host   progress  (zero or more)
 *   worker -> host   completed | failed | cancelled   (exactly one, then the worker exits)
 *
 * Both sides validate every message. A worker that exits without a terminal message has
 * crashed. Paths are absolute; the worker re-checks every one against the project roots.
 */

export const MEDIA_WORKER_PROTOCOL_VERSION = 1 as const;

const AbsolutePathSchema = z
  .string()
  .min(1)
  .max(32_767)
  .refine((value) => !value.includes("\0") && isAbsolute(value), {
    message: "Expected an absolute path",
  });

export const MediaWorkerDirectoriesSchema = z
  .object({
    projectRoot: AbsolutePathSchema,
    temporaryRoot: AbsolutePathSchema,
    proxyRoot: AbsolutePathSchema,
    renderOutputRoot: AbsolutePathSchema,
  })
  .strict();

/** Lower-resolution H.264 MP4 for Preview. */
export const ProxyJobSettingsSchema = z
  .object({
    operation: z.literal("proxy"),
    width: PositiveIntegerSchema,
    height: PositiveIntegerSchema,
    /** Frame-rate cap; null keeps the source rate. */
    maxFrameRate: z.number().positive().finite().nullable(),
    includeAudio: z.boolean(),
  })
  .strict();

/** One JPEG poster frame. */
export const ThumbnailJobSettingsSchema = z
  .object({
    operation: z.literal("thumbnail"),
    atUs: TimeUsSchema,
    width: PositiveIntegerSchema,
    height: PositiveIntegerSchema,
  })
  .strict();

/** Min/max peaks of mono 16-bit audio, in the audiowaveform JSON layout. */
export const WaveformJobSettingsSchema = z
  .object({
    operation: z.literal("waveform"),
    sampleRate: PositiveIntegerSchema,
    samplesPerPixel: PositiveIntegerSchema,
  })
  .strict();

/** 16-bit PCM WAV for later transcription. */
export const AudioExtractionJobSettingsSchema = z
  .object({
    operation: z.literal("audio_extraction"),
    sampleRate: PositiveIntegerSchema,
    channels: z.number().int().min(1).max(2),
  })
  .strict();

export const MediaJobSettingsSchema = z.discriminatedUnion("operation", [
  ProxyJobSettingsSchema,
  ThumbnailJobSettingsSchema,
  WaveformJobSettingsSchema,
  AudioExtractionJobSettingsSchema,
]);

export const MediaWorkerJobSchema = z
  .object({
    protocolVersion: z.literal(MEDIA_WORKER_PROTOCOL_VERSION),
    jobId: IdSchema,
    projectId: IdSchema,
    assetId: IdSchema,
    /** Canonical path or file: URI of the Source Asset. Only ever read. */
    inputPath: z.string().min(1).max(32_767),
    /** Final output file: inside the proxy root, or the temporary root for extracted audio. */
    outputPath: AbsolutePathSchema,
    /** Scratch directory inside the temporary root, removed when the job ends. */
    workDirectory: AbsolutePathSchema,
    directories: MediaWorkerDirectoriesSchema,
    mediaRoots: z.array(AbsolutePathSchema),
    sourceDurationUs: TimeUsSchema,
    settings: MediaJobSettingsSchema,
    timeoutMs: PositiveIntegerSchema,
  })
  .strict();

export const MediaWorkerToolsSchema = z
  .object({
    ffmpegPath: AbsolutePathSchema.nullable(),
    ffprobePath: AbsolutePathSchema.nullable(),
  })
  .strict();

export const HostToWorkerMessageSchema = z.discriminatedUnion("type", [
  z
    .object({ type: z.literal("run"), job: MediaWorkerJobSchema, tools: MediaWorkerToolsSchema })
    .strict(),
  z.object({ type: z.literal("cancel") }).strict(),
]);

export const MediaWorkerProgressSchema = z
  .object({
    percent: z.number().min(0).max(100),
    processedDurationUs: TimeUsSchema.nullable(),
    phase: z.string().min(1).max(64),
  })
  .strict();

export const MediaWorkerErrorSchema = z
  .object({
    code: z.string().min(1).max(128),
    message: z.string().min(1).max(2_048),
    details: JsonValueSchema.nullable(),
  })
  .strict();

export const WorkerToHostMessageSchema = z.discriminatedUnion("type", [
  z
    .object({ type: z.literal("progress"), jobId: IdSchema, progress: MediaWorkerProgressSchema })
    .strict(),
  z
    .object({ type: z.literal("completed"), jobId: IdSchema, output: MediaJobOutputV1Schema })
    .strict(),
  z.object({ type: z.literal("failed"), jobId: IdSchema, error: MediaWorkerErrorSchema }).strict(),
  z.object({ type: z.literal("cancelled"), jobId: IdSchema }).strict(),
]);

export type MediaWorkerDirectories = z.infer<typeof MediaWorkerDirectoriesSchema>;
export type ProxyJobSettings = z.infer<typeof ProxyJobSettingsSchema>;
export type ThumbnailJobSettings = z.infer<typeof ThumbnailJobSettingsSchema>;
export type WaveformJobSettings = z.infer<typeof WaveformJobSettingsSchema>;
export type AudioExtractionJobSettings = z.infer<typeof AudioExtractionJobSettingsSchema>;
export type MediaJobSettings = z.infer<typeof MediaJobSettingsSchema>;
export type MediaWorkerJob = z.infer<typeof MediaWorkerJobSchema>;
export type MediaWorkerTools = z.infer<typeof MediaWorkerToolsSchema>;
export type HostToWorkerMessage = z.infer<typeof HostToWorkerMessageSchema>;
export type MediaWorkerProgress = z.infer<typeof MediaWorkerProgressSchema>;
export type WorkerToHostMessage = z.infer<typeof WorkerToHostMessageSchema>;
