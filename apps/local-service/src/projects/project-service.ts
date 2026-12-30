import { recordingCount } from "../recordings/recording-service.js";
import { createHash, randomUUID } from "node:crypto";
import { readdir, rm, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONTRACT_SCHEMA_VERSION,
  HistoryRequestV1Schema,
  ProjectSnapshotV1Schema,
  type ApplyCommandRequestV1,
  type CreateProjectRequestV1,
  type ImportAssetsRequestV1,
  type ImportAssetsResponseV1,
  type ImportedAssetResultV1,
  type ProjectSnapshotV1,
  type SourceAssetV1,
  type TimelineVariantV1,
  type TrackV1,
  type TranscriptV1,
} from "@opencut/contracts";
import { createProjectMediaPathPolicy } from "@opencut/media-process";
import type { ProjectStoreDatabase } from "@opencut/project-store/database";
import { ensureProjectDirectories, getProjectDirectoryPaths } from "@opencut/project-store/paths";
import {
  OutboxRepository,
  ProjectRepository,
  type ProjectOperation,
  type ProjectSummaryRecord,
} from "@opencut/project-store/repository";
import {
  assertCurrentProjectSchemaVersion,
  CURRENT_PROJECT_SCHEMA_VERSION,
} from "@opencut/project-store/schema-version";
import { ProjectSnapshotStore } from "@opencut/project-store/snapshots";
import { runInTransaction } from "@opencut/project-store/transaction";
import {
  applyCommand,
  canRedo,
  canUndo,
  DOMAIN_ERROR_CODES,
  findRegisteredSourceAsset,
  redo,
  registerSourceAssets,
  undo,
  updateSourceAssetProxy,
  upsertTranscript,
  validateProject,
  type EditHistoryState,
  type PreviewInvalidation,
  type PreviewInvalidationTarget,
} from "@opencut/timeline-core";
import type { z } from "zod";

import { SERVICE_ERROR_CODES, ServiceError } from "../errors.js";
import { projectDirectoryPathsFor } from "../paths.js";
import {
  mapDomainError,
  projectDataInvalid,
  projectNotFound,
  revisionConflict,
} from "./domain-errors.js";
import {
  defaultAssetImportMedia,
  inspectImportSources,
  type AssetImportMedia,
  type AssetImportOptions,
} from "./asset-import.js";
import type { AutosaveService } from "./autosave.js";
import type { OutboxPublisher } from "./event-publisher.js";
import { appendProjectEvents, type PendingEvent } from "./project-events.js";
import { snapshotWriteError, writeProjectSnapshotFile } from "./project-snapshots.js";

/** A Project in the project list, with what the project browser shows on its card. */
export interface ProjectSummary extends ProjectSummaryRecord {
  /** Source Assets in the Project. */
  readonly assetCount: number;
  /** Length of the active Timeline variant. */
  readonly durationUs: number;
  /**
   * The asset whose thumbnail stands for the Project: the first video or image clip on
   * the active variant, else the first video or image asset. Null when there is none.
   */
  readonly coverAssetId: string | null;
}

/** A Project in the trash. */
export interface TrashedProjectSummary extends ProjectSummary {
  readonly trashedAt: string;
  /** Exported videos in the Project's folder, deleted with it if it is deleted for good. */
  readonly exportCount: number;
  /** Voice-over recordings made in OpenCut, also deleted with it. */
  readonly recordingCount: number;
}

function summaryOf(record: ProjectSummaryRecord, snapshot: ProjectSnapshotV1): ProjectSummary {
  return {
    projectId: record.projectId,
    name: record.name,
    revision: record.revision,
    updatedAt: record.updatedAt,
    assetCount: Object.keys(snapshot.assets).length,
    durationUs: snapshot.variants[snapshot.activeVariantId]?.durationUs ?? 0,
    coverAssetId: coverAssetOf(snapshot),
  };
}

/** Exported for tests. */
export function coverAssetOf(snapshot: ProjectSnapshotV1): string | null {
  const visual = (assetId: string) => {
    const kind = snapshot.assets[assetId]?.kind;
    return kind === "video" || kind === "image";
  };
  const variant = snapshot.variants[snapshot.activeVariantId];
  const clips = [...(variant?.tracks ?? [])]
    .filter((track) => track.kind === "video")
    .sort((a, b) => a.order - b.order)
    .flatMap((track) => [...track.clips].sort((a, b) => a.timelineStartUs - b.timelineStartUs));
  for (const clip of clips) {
    if (clip.assetId !== null && visual(clip.assetId)) return clip.assetId;
  }
  return Object.keys(snapshot.assets).find(visual) ?? null;
}

/** Body of undo, redo, and save requests (HistoryRequestV1 and SaveProjectRequestV1). */
export type HistoryRequest = z.infer<typeof HistoryRequestV1Schema>;

export interface SnapshotResponseBody {
  readonly snapshot: ProjectSnapshotV1;
}

export interface SaveResponseBody {
  readonly revision: number;
  readonly savedAt: string;
}

/** Outcome of a mutating request. `replayed` is true when a stored response was returned. */
export interface MutationResult<TBody> {
  readonly status: number;
  readonly body: TBody;
  readonly replayed: boolean;
}

export interface ProjectServiceOptions {
  readonly storage: ProjectStoreDatabase;
  readonly publisher: OutboxPublisher;
  readonly now?: () => Date;
  readonly createId?: () => string;
  /** How long completed responses stay replayable. Defaults to 24 hours. */
  readonly idempotencyRetentionMs?: number;
  /** Snapshot files and metadata. Defaults to a store over `storage`. */
  readonly snapshots?: ProjectSnapshotStore;
  /** Notified after each committed change. Without it, no Autosave Snapshots are written. */
  readonly autosave?: AutosaveService;
  /** FFprobe adapter and importable directories for Source Asset import. */
  readonly assetImport?: AssetImportOptions;
  /**
   * Called after an import commits with the newly registered Source Assets, for example
   * to queue Proxy Media. Exceptions are ignored so the import result is unaffected.
   */
  readonly onAssetsImported?: (projectId: string, assets: readonly SourceAssetV1[]) => void;
}

const DEFAULT_IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1000;
const PRUNE_INTERVAL_MS = 60 * 1000;
const ALL_PREVIEW_TARGETS: readonly PreviewInvalidationTarget[] = [
  "composition",
  "audio",
  "captions",
  "layout",
];
const CREATE_SCOPE = "projects";

/** Default empty Timeline: one lane per Track kind so clips can be added immediately. */
const DEFAULT_TRACKS: readonly Pick<TrackV1, "id" | "kind" | "order" | "rippleEnabled">[] = [
  { id: "track-video-1", kind: "video", order: 0, rippleEnabled: true },
  { id: "track-audio-1", kind: "audio", order: 1, rippleEnabled: true },
  { id: "track-caption-1", kind: "caption", order: 2, rippleEnabled: true },
  { id: "track-graphic-1", kind: "graphic", order: 3, rippleEnabled: true },
];

type MutationWork<TBody> = () => { status: number; body: TBody };

/** True when a Source Asset's `file:` URI names an existing regular file. */
async function sourceFileExists(sourceUri: string): Promise<boolean> {
  try {
    return (await stat(fileURLToPath(sourceUri))).isFile();
  } catch {
    return false;
  }
}

function projectScope(projectId: string): string {
  return `project:${projectId}`;
}

function requestFingerprint(operation: string, projectId: string | null, body: unknown): string {
  return createHash("sha256").update(JSON.stringify({ operation, projectId, body })).digest("hex");
}

/** Checkpoints keep editable state only; timeline-core replaces revision and history on restore. */
function toCheckpointJson(snapshot: ProjectSnapshotV1): string {
  return JSON.stringify({ ...snapshot, history: { cursor: 0, entries: [] } });
}

function changedVariantIds(before: ProjectSnapshotV1, after: ProjectSnapshotV1): string[] {
  return Object.keys(after.variants)
    .filter(
      (variantId) =>
        JSON.stringify(before.variants[variantId]) !== JSON.stringify(after.variants[variantId]),
    )
    .sort();
}

/** Groups timeline-core invalidations by variant; event reasons are the targets to refresh. */
function groupInvalidations(
  invalidations: readonly PreviewInvalidation[],
): Map<string, PreviewInvalidationTarget[]> {
  const grouped = new Map<string, Set<PreviewInvalidationTarget>>();
  for (const invalidation of invalidations) {
    const targets = grouped.get(invalidation.variantId) ?? new Set();
    for (const target of invalidation.targets) targets.add(target);
    grouped.set(invalidation.variantId, targets);
  }
  return new Map(
    [...grouped].map(([variantId, targets]) => [
      variantId,
      ALL_PREVIEW_TARGETS.filter((target) => targets.has(target)),
    ]),
  );
}

/**
 * Project creation, loading, editing, history, and save. timeline-core performs every
 * state change; this service persists the result, the command log, Edit History
 * checkpoints, the idempotency record, and outbox events in one SQLite transaction, then
 * drains the outbox to WebSocket subscribers after the commit.
 */
export class ProjectService {
  readonly #storage: ProjectStoreDatabase;
  readonly #projects: ProjectRepository;
  readonly #outbox: OutboxRepository;
  readonly #publisher: OutboxPublisher;
  readonly #now: () => Date;
  readonly #createId: () => string;
  readonly #retentionMs: number;
  readonly #snapshots: ProjectSnapshotStore;
  readonly #autosave: AutosaveService | undefined;
  readonly #importMedia: AssetImportMedia;
  readonly #mediaRoots: readonly string[];
  readonly #onAssetsImported: ProjectServiceOptions["onAssetsImported"];
  #lastPruneAt = Number.NEGATIVE_INFINITY;

  public constructor(options: ProjectServiceOptions) {
    this.#storage = options.storage;
    this.#projects = new ProjectRepository(options.storage.database);
    this.#outbox = new OutboxRepository(options.storage.database);
    this.#publisher = options.publisher;
    this.#now = options.now ?? (() => new Date());
    this.#createId = options.createId ?? randomUUID;
    this.#retentionMs = options.idempotencyRetentionMs ?? DEFAULT_IDEMPOTENCY_RETENTION_MS;
    this.#snapshots = options.snapshots ?? new ProjectSnapshotStore(options.storage);
    this.#autosave = options.autosave;
    this.#importMedia = options.assetImport?.media ?? defaultAssetImportMedia();
    this.#mediaRoots = [...(options.assetImport?.mediaRoots ?? [])];
    this.#onAssetsImported = options.onAssetsImported;
    if (!this.#mediaRoots.every((root) => isAbsolute(root))) {
      throw new TypeError("Asset import media roots must be absolute paths.");
    }
  }

  public listProjects(): ProjectSummary[] {
    return this.#projects.listProjects().map((summary) => {
      let snapshot: ProjectSnapshotV1;
      try {
        snapshot = this.#readHead(summary.projectId);
      } catch {
        // A damaged project still appears, so it can be opened and recovered.
        return { ...summary, assetCount: 0, durationUs: 0, coverAssetId: null };
      }
      return summaryOf(summary, snapshot);
    });
  }

  /** Projects in the trash, most recently trashed first. */
  public async listTrash(): Promise<TrashedProjectSummary[]> {
    return Promise.all(
      this.#projects.listTrashedProjects().map(async (record) => {
        const head = this.#projects.getTrashedProjectHead(record.projectId);
        let base: ProjectSummary = { ...record, assetCount: 0, durationUs: 0, coverAssetId: null };
        try {
          const parsed = ProjectSnapshotV1Schema.safeParse(JSON.parse(head?.snapshotJson ?? ""));
          if (parsed.success) base = summaryOf(record, parsed.data);
        } catch {
          // A damaged project still appears in the trash, so it can be deleted.
        }
        return {
          ...base,
          trashedAt: record.trashedAt,
          exportCount: await this.#exportCount(record.projectId),
          recordingCount: await recordingCount(this.#storage.paths, record.projectId),
        };
      }),
    );
  }

  /**
   * Moves a Project to the trash: it leaves the Project list and cannot be opened or
   * changed, but nothing is deleted. Refused while its media, exports, or transcription
   * are still running. Trashing a Project already in the trash does nothing.
   */
  public trashProject(projectId: string): void {
    this.#assertProjectId(projectId);
    runInTransaction(this.#storage.database, () => {
      if (this.#projects.getProjectHead(projectId) === undefined) {
        if (this.#projects.getTrashedProjectHead(projectId) !== undefined) return;
        throw projectNotFound();
      }
      if (this.#projects.activeWorkCount(projectId) > 0) {
        throw new ServiceError(
          409,
          SERVICE_ERROR_CODES.projectBusy,
          "This project is still exporting, transcribing, or preparing media. Wait for that to finish, or cancel it, then move the project to the trash.",
        );
      }
      this.#projects.trashProject(projectId, this.#now().toISOString());
    });
  }

  /** Takes a Project out of the trash. Restoring a Project not in the trash does nothing. */
  public restoreProject(projectId: string): ProjectSummary {
    this.#assertProjectId(projectId);
    runInTransaction(this.#storage.database, () => {
      if (this.#projects.getTrashedProjectHead(projectId) !== undefined) {
        this.#projects.restoreProject(projectId, this.#now().toISOString());
      } else if (this.#projects.getProjectHead(projectId) === undefined) {
        throw projectNotFound();
      }
    });
    const summary = this.listProjects().find((item) => item.projectId === projectId);
    if (summary === undefined) throw projectNotFound();
    return summary;
  }

  /**
   * Deletes a trashed Project for good: its records, history, snapshots, preview copies,
   * and exported videos in its folder. The media files it imported are never touched.
   * Only Projects in the trash can be deleted.
   */
  public async deleteProjectPermanently(projectId: string): Promise<void> {
    this.#assertProjectId(projectId);
    const directories = projectDirectoryPathsFor(this.#storage.paths, projectId);
    runInTransaction(this.#storage.database, () => {
      if (this.#projects.getTrashedProjectHead(projectId) === undefined) {
        throw this.#projects.getProjectHead(projectId) === undefined
          ? projectNotFound()
          : new ServiceError(
              409,
              SERVICE_ERROR_CODES.projectBusy,
              "Only projects in the trash can be deleted. Move it to the trash first.",
            );
      }
      if (this.#projects.activeWorkCount(projectId) > 0) {
        throw new ServiceError(
          409,
          SERVICE_ERROR_CODES.projectBusy,
          "This project still has work running. Wait a moment, then delete it again.",
        );
      }
      this.#projects.deleteTrashedProject(projectId);
    });
    // An autosave already writing must finish first, so it cannot leave files behind.
    await this.#autosave?.whenIdle();
    // The folder holds only OpenCut's own files for this Project (the project id was
    // checked, so it is a folder directly inside the projects root).
    await rm(directories.projectRoot, { recursive: true, force: true });
  }

  async #exportCount(projectId: string): Promise<number> {
    const directories = projectDirectoryPathsFor(this.#storage.paths, projectId);
    try {
      const entries = await readdir(directories.renderOutputRoot);
      return entries.filter((name) => name.toLowerCase().endsWith(".mp4")).length;
    } catch {
      return 0;
    }
  }

  public projectExists(projectId: string): boolean {
    return this.#projects.getProjectHead(projectId) !== undefined;
  }

  public loadProject(projectId: string): ProjectSnapshotV1 {
    return this.#readHead(projectId);
  }

  /**
   * Loads a Project for the editor and reports whether each Source Asset's file is
   * present now (Requirement 7.4). An asset whose file no longer exists, or is no longer
   * a regular file, is returned as `missing`; one whose file is back is `available`.
   * Clips that reference a missing asset are returned unchanged, so the editor can mark
   * them while the rest of the Project loads. The check is not persisted: it creates no
   * revision and the stored asset record is untouched. `unsupported` assets are
   * returned as stored.
   */
  public async loadProjectWithSourceAvailability(projectId: string): Promise<ProjectSnapshotV1> {
    const snapshot = this.#readHead(projectId);
    const entries = await Promise.all(
      Object.entries(snapshot.assets).map(async ([assetId, asset]) => {
        if (asset.availability === "unsupported") return [assetId, asset] as const;
        const availability: SourceAssetV1["availability"] = (await sourceFileExists(
          asset.sourceUri,
        ))
          ? "available"
          : "missing";
        return [
          assetId,
          availability === asset.availability ? asset : { ...asset, availability },
        ] as const;
      }),
    );
    if (entries.every(([assetId, asset]) => snapshot.assets[assetId] === asset)) return snapshot;
    return { ...snapshot, assets: Object.fromEntries(entries) };
  }

  public async createProject(
    body: CreateProjectRequestV1,
    idempotencyKey: string,
  ): Promise<MutationResult<SnapshotResponseBody>> {
    const fingerprint = requestFingerprint("create_project", null, body);
    const replay = this.#findReplay<SnapshotResponseBody>(
      CREATE_SCOPE,
      idempotencyKey,
      fingerprint,
    );
    if (replay !== undefined) {
      return replay;
    }

    const projectId = this.#createId();
    const directories = getProjectDirectoryPaths(this.#storage.paths, projectId);
    await ensureProjectDirectories(directories);

    let result: MutationResult<SnapshotResponseBody>;
    try {
      result = this.#mutate(CREATE_SCOPE, idempotencyKey, fingerprint, () => {
        const createdAt = this.#now().toISOString();
        const snapshot = this.#initialSnapshot(projectId, body);
        const validation = validateProject(snapshot);
        if (!validation.success) {
          throw new Error("The initial project snapshot is invalid.");
        }

        this.#projects.insertProject({
          projectId,
          schemaVersion: CURRENT_PROJECT_SCHEMA_VERSION,
          name: snapshot.name,
          settingsJson: JSON.stringify(snapshot.settings),
          revision: snapshot.revision,
          snapshotJson: JSON.stringify(snapshot),
          createdAt,
        });
        this.#projects.insertHistoryCheckpoint(projectId, 0, toCheckpointJson(snapshot));
        this.#appendCommand(projectId, snapshot, "create", projectId, null, createdAt);
        return { status: 201, body: { snapshot } };
      });
    } catch (error) {
      await rm(directories.projectRoot, { recursive: true, force: true });
      throw error;
    }

    if (result.replayed) {
      // A concurrent request with the same key committed first; discard our directories.
      await rm(directories.projectRoot, { recursive: true, force: true });
    }
    return result;
  }

  public applyCommand(
    projectId: string,
    body: ApplyCommandRequestV1,
    idempotencyKey: string,
    /** Runs inside the same transaction when the command is newly applied. */
    alsoInTransaction: (snapshot: ProjectSnapshotV1) => void = () => undefined,
  ): MutationResult<SnapshotResponseBody> {
    this.#assertProjectId(projectId);
    const fingerprint = requestFingerprint("command", projectId, body);
    let changed = false;

    const result = this.#mutate(projectScope(projectId), idempotencyKey, fingerprint, () => {
      const head = this.#readHead(projectId);
      const appliedAt = this.#now().toISOString();

      let applied: ReturnType<typeof applyCommand>;
      try {
        applied = applyCommand(head, body.envelope, { appliedAt });
      } catch (error) {
        throw mapDomainError(error);
      }

      if (applied.replayed) {
        // timeline-core recognized an exact retry of a command already in the Edit History.
        return { status: 200, body: { snapshot: head } };
      }

      const next = applied.snapshot;
      const validation = validateProject(next);
      if (!validation.success) {
        throw new ServiceError(
          422,
          DOMAIN_ERROR_CODES.invalidEditCommand,
          "The command would leave the project in an invalid state.",
          {
            currentRevision: head.revision,
            details: {
              issues: validation.issues.map((issue) => ({
                path: issue.path.map((segment) => String(segment)),
                message: issue.message,
              })),
            },
          },
        );
      }

      this.#writeHead(head, next, appliedAt);
      this.#projects.truncateHistoryCheckpointsAfter(projectId, head.history.cursor);
      this.#projects.insertHistoryCheckpoint(
        projectId,
        next.history.cursor,
        toCheckpointJson(next),
      );
      this.#appendCommand(
        projectId,
        next,
        "command",
        body.envelope.id,
        JSON.stringify(body.envelope),
        appliedAt,
      );
      this.#appendEvents(projectId, appliedAt, [
        {
          type: "project.revision_changed",
          payload: { revision: next.revision, commandId: body.envelope.id },
        },
        ...[...groupInvalidations(applied.invalidations)].map(([variantId, reasons]) => ({
          type: "preview.invalidated" as const,
          payload: { variantId, reasons },
        })),
      ]);

      alsoInTransaction(next);
      changed = true;
      return { status: 200, body: { snapshot: next } };
    });

    if (changed) this.#notifyChanged(result.body.snapshot);
    return result;
  }

  public undo(projectId: string, body: HistoryRequest): MutationResult<SnapshotResponseBody> {
    return this.#moveHistory(projectId, body, "undo");
  }

  public redo(projectId: string, body: HistoryRequest): MutationResult<SnapshotResponseBody> {
    return this.#moveHistory(projectId, body, "redo");
  }

  /**
   * Explicit save. Writes a checksummed snapshot file of the current revision atomically,
   * then records the save and the snapshot metadata in one transaction. The save is
   * confirmed only after both succeed; a failed file write changes nothing.
   */
  public async save(
    projectId: string,
    body: HistoryRequest,
  ): Promise<MutationResult<SaveResponseBody>> {
    this.#assertProjectId(projectId);
    const scope = projectScope(projectId);
    const fingerprint = requestFingerprint("save", projectId, body);
    const replay = this.#findReplay<SaveResponseBody>(scope, body.idempotencyKey, fingerprint);
    if (replay !== undefined) {
      return replay;
    }

    // Reading validates that the persisted state can be reopened before confirming.
    const head = this.#readHead(projectId);
    if (body.expectedRevision !== head.revision) {
      throw revisionConflict(body.expectedRevision, head.revision);
    }

    const savedAt = this.#now().toISOString();
    let record: Awaited<ReturnType<typeof writeProjectSnapshotFile>>;
    try {
      record = await writeProjectSnapshotFile(
        this.#snapshots,
        head,
        "explicit",
        this.#createId(),
        savedAt,
      );
    } catch (error) {
      throw snapshotWriteError(error, head.revision);
    }

    let result: MutationResult<SaveResponseBody>;
    try {
      result = this.#mutate(scope, body.idempotencyKey, fingerprint, () => {
        // A command may have committed while the file was being written.
        const current = this.#readHead(projectId);
        if (current.revision !== head.revision) {
          throw revisionConflict(body.expectedRevision, current.revision);
        }
        this.#projects.markSaved(projectId, head.revision, savedAt);
        this.#snapshots.record(record);
        return { status: 200, body: { revision: head.revision, savedAt } };
      });
    } catch (error) {
      await this.#snapshots.discardFile(record).catch(() => undefined);
      throw error;
    }

    if (result.replayed) {
      // A concurrent request with the same key committed first.
      await this.#snapshots.discardFile(record).catch(() => undefined);
    }
    return result;
  }

  /**
   * Registers local files as immutable Source Assets. Each file is resolved through the
   * project's media path policy, fingerprinted, probed, and checked against the Supported
   * Media list before the transaction; files are only read. Registration is not an Edit
   * History entry: it commits a new revision, an `import_assets` command-log row, a
   * revision event, and the idempotency record in one transaction, and undo or redo never
   * remove a registered asset.
   *
   * Re-importing a file whose canonical location and fingerprint match a registered asset
   * returns that asset with status `existing` and creates nothing. A file whose bytes
   * changed since it was imported gets a new asset; the earlier asset keeps its record.
   * When nothing new is created the revision is unchanged and no event is written.
   */
  public async importAssets(
    projectId: string,
    body: ImportAssetsRequestV1,
    signal?: AbortSignal,
  ): Promise<MutationResult<ImportAssetsResponseV1>> {
    this.#assertProjectId(projectId);
    const scope = projectScope(projectId);
    const fingerprint = requestFingerprint("import_assets", projectId, body);
    const replay = this.#findReplay<ImportAssetsResponseV1>(
      scope,
      body.idempotencyKey,
      fingerprint,
    );
    if (replay !== undefined) {
      return replay;
    }

    this.#readHead(projectId);
    const policy = createProjectMediaPathPolicy(
      projectDirectoryPathsFor(this.#storage.paths, projectId),
      { mediaRoots: this.#mediaRoots },
    );
    const outcomes = await inspectImportSources(this.#importMedia, policy, body.sourceUris, signal);

    let committed: ProjectSnapshotV1 | undefined;
    let registered: SourceAssetV1[] = [];
    const result = this.#mutate(scope, body.idempotencyKey, fingerprint, () => {
      // Read the head inside the transaction so concurrent imports deduplicate correctly.
      const head = this.#readHead(projectId);
      const created: SourceAssetV1[] = [];
      const accepted: ImportedAssetResultV1[] = [];

      for (const outcome of outcomes) {
        if (!outcome.ok) continue;
        const { source } = outcome;
        const existing =
          findRegisteredSourceAsset(head, source.sourceUri, source.fingerprint) ??
          created.find(
            (asset) =>
              asset.sourceUri === source.sourceUri && asset.fingerprint === source.fingerprint,
          );
        if (existing !== undefined) {
          accepted.push({
            index: outcome.index,
            displayName: source.displayName,
            status: "existing",
            asset: existing,
          });
          continue;
        }
        const asset: SourceAssetV1 = {
          id: `asset-${this.#createId()}`,
          kind: source.kind,
          sourceUri: source.sourceUri,
          fingerprint: source.fingerprint,
          probe: source.probe,
          proxy: null,
          availability: "available",
        };
        created.push(asset);
        accepted.push({
          index: outcome.index,
          displayName: source.displayName,
          status: "created",
          asset,
        });
      }

      const rejected = outcomes.flatMap((outcome) => (outcome.ok ? [] : [outcome.rejection]));
      if (created.length === 0) {
        return { status: 200, body: { revision: head.revision, accepted, rejected } };
      }

      let next: ProjectSnapshotV1;
      try {
        next = registerSourceAssets(head, created);
      } catch (error) {
        throw mapDomainError(error);
      }
      if (!validateProject(next).success) {
        throw projectDataInvalid(head.revision);
      }

      const occurredAt = this.#now().toISOString();
      const operationId = this.#createId();
      this.#writeHead(head, next, occurredAt);
      this.#appendCommand(
        projectId,
        next,
        "import_assets",
        operationId,
        JSON.stringify({ assets: created }),
        occurredAt,
      );
      this.#appendEvents(projectId, occurredAt, [
        {
          type: "project.revision_changed",
          payload: { revision: next.revision, commandId: operationId },
        },
      ]);

      committed = next;
      registered = created;
      return { status: 201, body: { revision: next.revision, accepted, rejected } };
    });

    if (committed !== undefined) {
      this.#notifyChanged(committed);
      try {
        this.#onAssetsImported?.(projectId, registered);
      } catch {
        // Derived media is best effort; the import itself has committed.
      }
    }
    return result;
  }

  /**
   * Stores a Transcript produced by transcription. Like asset registration and proxy
   * updates, this creates a revision outside the Edit History (logged as
   * `update_transcript`), so undo never removes transcription results. Clips are not
   * changed, so Preview is not invalidated.
   */
  public updateTranscript(
    projectId: string,
    transcript: TranscriptV1,
    alsoInTransaction: () => void = () => undefined,
  ): ProjectSnapshotV1 {
    let changed = false;
    const snapshot = runInTransaction(this.#storage.database, () => {
      const head = this.#readHead(projectId);
      if (JSON.stringify(head.transcripts[transcript.id]) === JSON.stringify(transcript)) {
        alsoInTransaction();
        return head;
      }
      let next: ProjectSnapshotV1;
      try {
        next = upsertTranscript(head, transcript);
      } catch (error) {
        throw mapDomainError(error);
      }
      if (!validateProject(next).success) {
        throw projectDataInvalid(head.revision);
      }
      const occurredAt = this.#now().toISOString();
      const operationId = this.#createId();
      this.#writeHead(head, next, occurredAt);
      this.#appendCommand(
        projectId,
        next,
        "update_transcript",
        operationId,
        JSON.stringify({ transcript }),
        occurredAt,
      );
      this.#appendEvents(projectId, occurredAt, [
        {
          type: "project.revision_changed",
          payload: { revision: next.revision, commandId: operationId },
        },
      ]);
      alsoInTransaction();
      changed = true;
      return next;
    });
    this.#publisher.drain();
    if (changed) this.#notifyChanged(snapshot);
    return snapshot;
  }

  /**
   * Records the Proxy Media descriptor of one Source Asset. Like an import, this commits
   * a new revision outside the Edit History, logged as `update_asset_proxy`, with a
   * revision event and Preview invalidations for variants that use the asset. Only the
   * asset's `proxy` changes; the Source Asset file and its other fields are untouched.
   *
   * `alsoInTransaction` runs inside the same transaction, so a media job's completion
   * and the descriptor it produced commit together. It must not open a transaction.
   * When the descriptor is already current, no revision is created but
   * `alsoInTransaction` still runs. Returns the resulting snapshot.
   */
  public updateAssetProxy(
    projectId: string,
    assetId: string,
    proxy: NonNullable<SourceAssetV1["proxy"]> | null,
    alsoInTransaction: () => void = () => undefined,
  ): ProjectSnapshotV1 {
    let changed = false;
    const snapshot = runInTransaction(this.#storage.database, () => {
      const head = this.#readHead(projectId);
      const asset = head.assets[assetId];
      if (asset !== undefined && JSON.stringify(asset.proxy) === JSON.stringify(proxy)) {
        alsoInTransaction();
        return head;
      }

      let next: ProjectSnapshotV1;
      try {
        next = updateSourceAssetProxy(head, assetId, proxy);
      } catch (error) {
        throw mapDomainError(error);
      }
      if (!validateProject(next).success) {
        throw projectDataInvalid(head.revision);
      }

      const occurredAt = this.#now().toISOString();
      const operationId = this.#createId();
      this.#writeHead(head, next, occurredAt);
      this.#appendCommand(
        projectId,
        next,
        "update_asset_proxy",
        operationId,
        JSON.stringify({ assetId, proxy }),
        occurredAt,
      );
      const usingVariants = Object.values(next.variants)
        .filter((variant) =>
          variant.tracks.some((track) => track.clips.some((clip) => clip.assetId === assetId)),
        )
        .map((variant) => variant.id)
        .sort();
      this.#appendEvents(projectId, occurredAt, [
        {
          type: "project.revision_changed",
          payload: { revision: next.revision, commandId: operationId },
        },
        ...usingVariants.map((variantId) => ({
          type: "preview.invalidated" as const,
          payload: { variantId, reasons: ["composition", "audio"] },
        })),
      ]);
      alsoInTransaction();
      changed = true;
      return next;
    });

    this.#publisher.drain();
    if (changed) this.#notifyChanged(snapshot);
    return snapshot;
  }

  #moveHistory(
    projectId: string,
    body: HistoryRequest,
    operation: "undo" | "redo",
  ): MutationResult<SnapshotResponseBody> {
    this.#assertProjectId(projectId);
    const fingerprint = requestFingerprint(operation, projectId, body);
    let changed = false;

    const result = this.#mutate(projectScope(projectId), body.idempotencyKey, fingerprint, () => {
      const head = this.#readHead(projectId);
      if (body.expectedRevision !== head.revision) {
        throw revisionConflict(body.expectedRevision, head.revision);
      }

      const state = this.#historyState(head);
      const allowed = operation === "undo" ? canUndo(state) : canRedo(state);
      if (!allowed) {
        throw new ServiceError(
          409,
          operation === "undo"
            ? SERVICE_ERROR_CODES.nothingToUndo
            : SERVICE_ERROR_CODES.nothingToRedo,
          operation === "undo" ? "There is no edit to undo." : "There is no edit to redo.",
          { currentRevision: head.revision },
        );
      }

      const next = (operation === "undo" ? undo(state) : redo(state)).snapshot;
      if (!ProjectSnapshotV1Schema.safeParse(next).success || !validateProject(next).success) {
        throw projectDataInvalid(head.revision);
      }

      const occurredAt = this.#now().toISOString();
      const operationId = this.#createId();
      this.#writeHead(head, next, occurredAt);
      this.#appendCommand(projectId, next, operation, operationId, null, occurredAt);
      this.#appendEvents(projectId, occurredAt, [
        {
          type: "project.revision_changed",
          payload: { revision: next.revision, commandId: operationId },
        },
        ...changedVariantIds(head, next).map((variantId) => ({
          type: "preview.invalidated" as const,
          payload: { variantId, reasons: [...ALL_PREVIEW_TARGETS] },
        })),
      ]);

      changed = true;
      return { status: 200, body: { snapshot: next } };
    });

    if (changed) this.#notifyChanged(result.body.snapshot);
    return result;
  }

  /** Starts the autosave countdown after a committed change. */
  #notifyChanged(snapshot: ProjectSnapshotV1): void {
    this.#autosave?.notifyChanged(snapshot.projectId, snapshot.settings.autosaveInactivityMs);
  }

  /**
   * Runs one mutation in a transaction together with its idempotency record. A retry with
   * the same key and request returns the stored response without running `work`; the same
   * key with a different request is rejected. Failed mutations store nothing.
   */
  #mutate<TBody>(
    scope: string,
    idempotencyKey: string,
    fingerprint: string,
    work: MutationWork<TBody>,
  ): MutationResult<TBody> {
    const result = runInTransaction(this.#storage.database, (): MutationResult<TBody> => {
      this.#pruneIdempotencyRecords();
      const replay = this.#findReplay<TBody>(scope, idempotencyKey, fingerprint);
      if (replay !== undefined) {
        return replay;
      }

      const outcome = work();
      this.#projects.insertIdempotencyRecord({
        scope,
        idempotencyKey,
        requestFingerprint: fingerprint,
        responseStatus: outcome.status,
        responseJson: JSON.stringify(outcome.body),
        createdAt: this.#now().toISOString(),
      });
      return { ...outcome, replayed: false };
    });

    if (!result.replayed) {
      this.#publisher.drain();
    }
    return result;
  }

  #findReplay<TBody>(
    scope: string,
    idempotencyKey: string,
    fingerprint: string,
  ): MutationResult<TBody> | undefined {
    const record = this.#projects.getIdempotencyRecord(scope, idempotencyKey);
    if (record === undefined) {
      return undefined;
    }
    if (record.requestFingerprint !== fingerprint) {
      throw new ServiceError(
        409,
        SERVICE_ERROR_CODES.idempotencyKeyConflict,
        "The idempotency key has already been used for a different request.",
      );
    }
    return {
      status: record.responseStatus,
      body: JSON.parse(record.responseJson) as TBody,
      replayed: true,
    };
  }

  #pruneIdempotencyRecords(): void {
    const now = this.#now().getTime();
    if (now - this.#lastPruneAt < PRUNE_INTERVAL_MS) {
      return;
    }
    this.#lastPruneAt = now;
    this.#projects.pruneIdempotencyRecords(new Date(now - this.#retentionMs).toISOString());
  }

  #assertProjectId(projectId: string): void {
    projectDirectoryPathsFor(this.#storage.paths, projectId);
  }

  #readHead(projectId: string): ProjectSnapshotV1 {
    this.#assertProjectId(projectId);
    const head = this.#projects.getProjectHead(projectId);
    if (head === undefined) {
      throw projectNotFound();
    }

    let raw: unknown;
    try {
      raw = JSON.parse(head.snapshotJson);
    } catch {
      throw projectDataInvalid(head.revision);
    }

    const parsed = ProjectSnapshotV1Schema.safeParse(raw);
    if (
      !parsed.success ||
      parsed.data.projectId !== projectId ||
      parsed.data.revision !== head.revision
    ) {
      throw projectDataInvalid(head.revision);
    }

    try {
      assertCurrentProjectSchemaVersion(parsed.data.schemaVersion);
    } catch {
      throw projectDataInvalid(head.revision);
    }

    return parsed.data;
  }

  #historyState(head: ProjectSnapshotV1): EditHistoryState {
    const checkpoints = this.#projects.listHistoryCheckpoints(head.projectId).map((json) => {
      try {
        return JSON.parse(json) as ProjectSnapshotV1;
      } catch {
        throw projectDataInvalid(head.revision);
      }
    });
    if (checkpoints.length !== head.history.entries.length + 1) {
      throw projectDataInvalid(head.revision);
    }
    return { snapshot: head, checkpoints };
  }

  #writeHead(previous: ProjectSnapshotV1, next: ProjectSnapshotV1, updatedAt: string): void {
    this.#projects.updateProjectHead({
      projectId: next.projectId,
      previousRevision: previous.revision,
      revision: next.revision,
      snapshotJson: JSON.stringify(next),
      updatedAt,
    });
  }

  #appendCommand(
    projectId: string,
    snapshot: ProjectSnapshotV1,
    operation: ProjectOperation,
    operationId: string,
    envelopeJson: string | null,
    createdAt: string,
  ): void {
    this.#projects.appendCommand({
      projectId,
      revision: snapshot.revision,
      operation,
      operationId,
      envelopeJson,
      historyCursor: snapshot.history.cursor,
      createdAt,
    });
  }

  #appendEvents(projectId: string, occurredAt: string, events: readonly PendingEvent[]): void {
    appendProjectEvents(this.#outbox, this.#createId, projectId, occurredAt, events);
  }

  #initialSnapshot(projectId: string, body: CreateProjectRequestV1): ProjectSnapshotV1 {
    const variantId = `variant-${this.#createId()}`;
    const variant: TimelineVariantV1 = {
      id: variantId,
      derivedFromVariantId: null,
      aspectRatio: "16:9",
      durationUs: 0,
      tracks: DEFAULT_TRACKS.map((track) => ({ ...track, clips: [] })),
      safeZonePreset: "youtube",
    };
    const snapshot: z.input<typeof ProjectSnapshotV1Schema> = {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      projectId,
      revision: 0,
      name: body.name,
      settings: { autosaveInactivityMs: body.autosaveInactivityMs, previewQuality: "full" },
      assets: {},
      transcripts: {},
      variants: { [variantId]: variant },
      activeVariantId: variantId,
      history: { cursor: 0, entries: [] },
    };
    return ProjectSnapshotV1Schema.parse(snapshot);
  }
}
