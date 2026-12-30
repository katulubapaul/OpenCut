import {
  IdSchema,
  IsoDateTimeSchema,
  ProjectRevisionSchema,
  ProjectSnapshotV1Schema,
} from "@opencut/contracts";
import { z } from "zod";

/*
 * Response bodies expected from the local service. @opencut/contracts defines request
 * and event schemas but not response bodies yet, so the client pins the shapes here and
 * validates every response before it reaches the store.
 */

export const ProjectSummarySchema = z
  .object({
    projectId: IdSchema,
    name: z.string().min(1).max(512),
    revision: ProjectRevisionSchema,
    updatedAt: IsoDateTimeSchema,
    assetCount: z.number().int().nonnegative(),
    durationUs: z.number().int().nonnegative(),
    /** Asset whose thumbnail stands for the Project, if any. */
    coverAssetId: IdSchema.nullable(),
  })
  .strict();

/**
 * Waveform peaks written by the media worker (audiowaveform JSON, version 2): for each
 * pixel, the minimum and maximum 16-bit sample of `samples_per_pixel` mono samples.
 */
export const WaveformPeaksSchema = z
  .object({
    version: z.literal(2),
    channels: z.literal(1),
    sample_rate: z.number().int().positive(),
    samples_per_pixel: z.number().int().positive(),
    bits: z.literal(16),
    length: z.number().int().nonnegative(),
    data: z.array(z.number().int().min(-32_768).max(32_767)),
  })
  .refine((peaks) => peaks.data.length === peaks.length * 2, {
    message: "Waveform data must hold a minimum and a maximum for each pixel.",
  });

/** GET /api/projects */
export const ProjectListResponseSchema = z
  .object({ projects: z.array(ProjectSummarySchema) })
  .strict();

/** A Project in the trash. */
export const TrashedProjectSummarySchema = ProjectSummarySchema.extend({
  trashedAt: IsoDateTimeSchema,
  /** Exported videos that are deleted with the Project if it is deleted for good. */
  exportCount: z.number().int().nonnegative(),
  /** Voice-over recordings made in OpenCut, also deleted with it. */
  recordingCount: z.number().int().nonnegative(),
}).strict();

/** GET /api/trash */
export const TrashListResponseSchema = z
  .object({ projects: z.array(TrashedProjectSummarySchema) })
  .strict();

/** POST /api/projects/:projectId/trash */
export const TrashProjectResponseSchema = z
  .object({ projectId: IdSchema, trashed: z.literal(true) })
  .strict();

/** POST /api/projects/:projectId/restore */
export const RestoreProjectResponseSchema = z.object({ project: ProjectSummarySchema }).strict();

/** DELETE /api/projects/:projectId */
export const DeleteProjectResponseSchema = z
  .object({ projectId: IdSchema, deleted: z.literal(true) })
  .strict();

/** POST /api/projects, GET /api/projects/:id, commands, undo, and redo. */
export const ProjectSnapshotResponseSchema = z
  .object({ snapshot: ProjectSnapshotV1Schema })
  .strict();

/** POST /api/projects/:id/save */
export const SaveProjectResponseSchema = z
  .object({
    revision: ProjectRevisionSchema,
    savedAt: IsoDateTimeSchema,
  })
  .strict();

const SnapshotKindSchema = z.enum(["autosave", "explicit"]);

export const RecoveryOfferSchema = z
  .object({
    projectId: IdSchema,
    projectName: z.string().min(1).max(512),
    kind: z.enum(["review", "restore"]),
    committedRevision: ProjectRevisionSchema,
    recoveredRevision: ProjectRevisionSchema.nullable(),
    savedRevision: ProjectRevisionSchema.nullable(),
    baseSource: z.enum(["database", "autosave", "explicit", "project_start", "none"]),
    snapshot: z
      .object({
        snapshotId: IdSchema,
        kind: SnapshotKindSchema,
        revision: ProjectRevisionSchema,
        createdAt: IsoDateTimeSchema,
      })
      .strict()
      .nullable(),
    editsAfterSnapshot: z.number().int().nonnegative(),
    unreadableSnapshots: z.array(
      z
        .object({
          snapshotId: IdSchema,
          kind: SnapshotKindSchema,
          revision: ProjectRevisionSchema,
          reason: z.string().min(1),
        })
        .strict(),
    ),
    lostRevisions: z
      .object({ fromRevision: ProjectRevisionSchema, toRevision: ProjectRevisionSchema })
      .strict()
      .nullable(),
    undoHistory: z.enum(["full", "limited"]),
    canAccept: z.boolean(),
    message: z.string().min(1),
    detectedAt: IsoDateTimeSchema,
  })
  .strict();

/** GET /api/recovery */
export const RecoveryStateResponseSchema = z
  .object({
    status: z.enum(["scanning", "ready", "failed"]),
    previousSession: z.enum(["none", "clean", "unclean"]).nullable(),
    offers: z.array(RecoveryOfferSchema),
  })
  .strict();

/** POST /api/recovery/:projectId/decision */
export const RecoveryDecisionResponseSchema = z
  .object({
    projectId: IdSchema,
    decision: z.enum(["accepted", "dismissed"]),
    revision: ProjectRevisionSchema.nullable(),
    message: z.string().min(1),
  })
  .strict();

export type ProjectSummary = z.infer<typeof ProjectSummarySchema>;
export type TrashedProjectSummary = z.infer<typeof TrashedProjectSummarySchema>;
export type WaveformPeaks = z.infer<typeof WaveformPeaksSchema>;
export type RecoveryOffer = z.infer<typeof RecoveryOfferSchema>;
export type RecoveryStateResponse = z.infer<typeof RecoveryStateResponseSchema>;
export type RecoveryDecisionResponse = z.infer<typeof RecoveryDecisionResponseSchema>;
export type SaveProjectResponse = z.infer<typeof SaveProjectResponseSchema>;
