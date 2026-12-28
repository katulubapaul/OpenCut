import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import {
  CONTRACT_SCHEMA_VERSION,
  type ProjectSnapshotV1,
  type ReframeClipRequestV1,
} from "@opencut/contracts";
import {
  createProjectMediaPathPolicy,
  isMediaProcessError,
  MEDIA_PROCESS_ERROR_CODES,
  type SubjectTrackRequest,
  type SubjectTrackSample,
} from "@opencut/media-process";
import { buildReframeCommand, planReframe, sourceAspect } from "@opencut/timeline-core";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import { projectDirectoryPathsFor } from "../paths.js";
import type { ProjectService } from "../projects/project-service.js";
import type { LocalServiceLogger } from "../server.js";
import type { ProjectStoreDatabase } from "@opencut/project-store/database";

/*
 * Automatic reframing (Requirements 6.4–6.6).
 *
 * The Creator designates the subject of a visual Clip. For video, the local tracker
 * follows it through the Clip's source range; images and Clips without motion data use
 * the designated point. The crop and the flagged ranges are then applied through the
 * normal command pipeline as one undoable `set_reframe` edit against the revision the
 * Creator saw, so a Project that changed meanwhile is not overwritten.
 */

export type SubjectTracker = (request: SubjectTrackRequest) => Promise<SubjectTrackSample[]>;

export const REFRAME_ERROR_CODES = {
  clipNotFound: "REFRAME_CLIP_NOT_FOUND",
  notVisual: "REFRAME_NOT_VISUAL",
  assetUnavailable: "REFRAME_ASSET_UNAVAILABLE",
  trackingFailed: "REFRAME_TRACKING_FAILED",
  trackerMissing: "REFRAME_TRACKER_MISSING",
} as const;

export const DEFAULT_REFRAME_TIMEOUT_MS = 120_000;

export interface ReframeServiceOptions {
  readonly storage: ProjectStoreDatabase;
  readonly projects: ProjectService;
  readonly tracker: SubjectTracker;
  readonly mediaRoots: readonly string[];
  readonly timeoutMs?: number;
  readonly logger?: LocalServiceLogger;
}

export class ReframeService {
  readonly #options: ReframeServiceOptions;
  readonly #timeoutMs: number;

  public constructor(options: ReframeServiceOptions) {
    this.#options = options;
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_REFRAME_TIMEOUT_MS;
  }

  public async reframe(
    projectId: string,
    body: ReframeClipRequestV1,
    signal?: AbortSignal,
  ): Promise<{ status: number; body: { snapshot: ProjectSnapshotV1 }; replayed: boolean }> {
    const { projects } = this.#options;
    const snapshot = projects.loadProject(projectId);
    if (snapshot.revision !== body.expectedRevision) {
      throw new ServiceError(
        409,
        SERVICE_ERROR_CODES.revisionConflict,
        "The project changed. Reload it and try again.",
        { currentRevision: snapshot.revision },
      );
    }
    const variant = snapshot.variants[body.variantId];
    const track = variant?.tracks.find((candidate) =>
      candidate.clips.some((clip) => clip.id === body.clipId),
    );
    const clip = track?.clips.find((candidate) => candidate.id === body.clipId);
    if (variant === undefined || track === undefined || clip === undefined) {
      throw new ServiceError(
        404,
        REFRAME_ERROR_CODES.clipNotFound,
        "The clip is not in this version.",
      );
    }
    if (track.kind !== "video" && track.kind !== "graphic") {
      throw new ServiceError(
        422,
        REFRAME_ERROR_CODES.notVisual,
        "Only video and image clips can be reframed.",
      );
    }
    const sourceEnd = clip.sourceStartUs + clip.sourceDurationUs;
    const designatedAtSourceUs = Math.min(
      Math.max(body.designatedAtSourceUs, clip.sourceStartUs),
      sourceEnd - 1,
    );
    const asset = clip.assetId === null ? undefined : snapshot.assets[clip.assetId];
    const stream = asset?.probe.streams.find(
      (item) => item.kind === "video" && item.width !== null && item.height !== null,
    );

    let samples: SubjectTrackSample[] = [];
    let method: "tracked" | "static" = "static";
    if (asset !== undefined && asset.kind === "video" && stream !== undefined) {
      if (asset.availability !== "available") {
        throw new ServiceError(
          422,
          REFRAME_ERROR_CODES.assetUnavailable,
          "The clip's source file is missing, so its subject cannot be followed. Relink the file first.",
        );
      }
      samples = await this.#track(projectId, {
        inputPath: fileURLToPath(asset.sourceUri),
        sourceStartUs: clip.sourceStartUs,
        sourceDurationUs: clip.sourceDurationUs,
        sourceWidth: stream.width ?? 16,
        sourceHeight: stream.height ?? 9,
        subject: body.subject,
        designatedAtSourceUs,
        signal,
      });
      method = "tracked";
    }

    const result = planReframe({
      variant,
      clip,
      sourceAspect: sourceAspect(snapshot, clip),
      designated: { point: body.subject, atSourceUs: designatedAtSourceUs },
      samples,
      method,
    });
    const command = buildReframeCommand(variant.id, clip.id, result);
    const applied = projects.applyCommand(
      projectId,
      {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        envelope: {
          id: `reframe-${body.idempotencyKey}`.slice(0, 256),
          idempotencyKey: body.idempotencyKey,
          expectedRevision: body.expectedRevision,
          actor: "creator",
          command,
        },
      },
      body.idempotencyKey,
    );
    return applied;
  }

  async #track(
    projectId: string,
    request: Omit<SubjectTrackRequest, "policy" | "temporaryDirectory" | "signal"> & {
      readonly signal: AbortSignal | undefined;
    },
  ): Promise<SubjectTrackSample[]> {
    const directories = projectDirectoryPathsFor(this.#options.storage.paths, projectId);
    const policy = createProjectMediaPathPolicy(directories, {
      mediaRoots: this.#options.mediaRoots,
    });
    await mkdir(directories.temporaryRoot, { recursive: true });
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    const signal =
      request.signal === undefined ? timeout : AbortSignal.any([timeout, request.signal]);
    try {
      return await this.#options.tracker({
        ...request,
        policy,
        temporaryDirectory: directories.temporaryRoot,
        signal,
      });
    } catch (error) {
      if (isMediaProcessError(error) && error.code === MEDIA_PROCESS_ERROR_CODES.binaryMissing) {
        throw new ServiceError(
          503,
          REFRAME_ERROR_CODES.trackerMissing,
          "FFmpeg is not available, so OpenCut cannot follow the subject. Install FFmpeg and try again.",
        );
      }
      this.#options.logger?.warn("Subject tracking failed", {
        projectId,
        code: isMediaProcessError(error) ? error.code : "unknown",
      });
      throw new ServiceError(
        422,
        REFRAME_ERROR_CODES.trackingFailed,
        timeout.aborted
          ? "Following the subject took too long. Try a shorter clip."
          : "OpenCut could not read the clip's video to follow the subject. Nothing was changed.",
      );
    }
  }
}
