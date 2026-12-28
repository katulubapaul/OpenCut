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

/** GET /api/projects */
export const ProjectListResponseSchema = z
  .object({ projects: z.array(ProjectSummarySchema) })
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
export type RecoveryOffer = z.infer<typeof RecoveryOfferSchema>;
export type RecoveryStateResponse = z.infer<typeof RecoveryStateResponseSchema>;
export type RecoveryDecisionResponse = z.infer<typeof RecoveryDecisionResponseSchema>;
export type SaveProjectResponse = z.infer<typeof SaveProjectResponseSchema>;
