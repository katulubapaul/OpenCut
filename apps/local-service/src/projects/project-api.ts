import { LoudnessService } from "../loudness/loudness-service.js";
import { loudnessRoutes } from "../loudness/loudness-routes.js";
import { FrameService } from "../frames/frame-service.js";
import { frameRoutes } from "../frames/frame-routes.js";
import { AudioCleanupService } from "../audio-cleanup/audio-cleanup-service.js";
import { audioCleanupRoutes } from "../audio-cleanup/audio-cleanup-routes.js";
import { SlidesService } from "../slides/slides-service.js";
import { PrivacyScanService, type TextReader } from "../privacy/privacy-scan-service.js";
import { privacyRoutes } from "../privacy/privacy-routes.js";
import { EquationService } from "../equations/equation-service.js";
import { equationRoutes } from "../equations/equation-routes.js";
import { slidesRoutes } from "../slides/slides-routes.js";
import { RecordingService, type RecordingMedia } from "../recordings/recording-service.js";
import { recordingRoutes } from "../recordings/recording-routes.js";
import { ProjectSnapshotStore, type AtomicWriteFileSystem } from "@opencut/project-store/snapshots";

import { AiPlanService, type AiPlanServiceOptions } from "../ai/ai-plan-service.js";
import { aiRoutes } from "../ai/ai-routes.js";
import { MemorySecretStore, type SecretStore } from "@opencut/mcp-host";

import { McpService, type McpServiceOptions } from "../mcp/mcp-service.js";
import { mcpRoutes } from "../mcp/mcp-routes.js";
import { ToolCallService } from "../mcp/tool-call-service.js";
import { ReframeService, type SubjectTracker } from "../reframe/reframe-service.js";
import { reframeRoutes } from "../reframe/reframe-routes.js";
import { RenderJobService } from "../renders/render-job-service.js";
import { renderRoutes } from "../renders/render-routes.js";
import {
  createForkedRenderWorkerLauncher,
  type RenderWorkerLauncher,
} from "@opencut/render-worker";
import { createMediaProcessAdapters, trackSubjectWithFfmpeg } from "@opencut/media-process";
import { fontRoutes } from "../fonts/font-routes.js";
import { BrandKitStore, brandKitRoutes } from "../brand/brand-kit-routes.js";
import { FileBrowser, fileBrowserRoutes } from "../media/file-browser.js";
import { MediaAccess } from "../media/media-access.js";
import { mediaRoutes } from "../media/media-routes.js";
import { mediaJobRoutes } from "../media-jobs/media-job-routes.js";
import { transcriptionRoutes } from "../transcription/transcription-routes.js";
import {
  TranscriptionService,
  type TranscriptionServiceOptions,
} from "../transcription/transcription-service.js";
import { MediaJobService, type MediaJobServiceOptions } from "../media-jobs/media-job-service.js";

import type {
  LocalServiceContext,
  LocalServiceHandle,
  LocalServiceOptions,
  LocalServiceRoute,
} from "../server.js";
import { startLocalService } from "../server.js";
import type { AssetImportOptions } from "./asset-import.js";
import { AutosaveService, type AutosaveTimers } from "./autosave.js";
import { OutboxPublisher } from "./event-publisher.js";
import { attachProjectEventStream, type ProjectEventStream } from "./event-stream.js";
import { recoveryRoutes } from "../recovery/recovery-routes.js";
import { RecoveryService } from "../recovery/recovery-service.js";
import { projectRoutes } from "./project-routes.js";
import { ProjectService } from "./project-service.js";

export interface ProjectAutosaveOptions {
  /** Inactivity and retry timers. Defaults to real timers. */
  readonly timers?: AutosaveTimers;
  /** Autosaves kept per project. Explicit saves and the newest valid snapshot are always kept. */
  readonly retainAutosaves?: number;
  readonly retryDelaysMs?: readonly number[];
}

export interface ProjectApiOptions {
  readonly now?: () => Date;
  readonly createId?: () => string;
  readonly idempotencyRetentionMs?: number;
  readonly autosave?: ProjectAutosaveOptions;
  /** Reads text for the privacy scan; Tesseract by default (tests substitute one). */
  readonly privacyReader?: () => Promise<TextReader>;
  /** FFprobe adapter and importable directories for Source Asset import. */
  readonly assetImport?: AssetImportOptions;
  /**
   * FFmpeg for saving voice-over recordings and freeze frames. Defaults to adapters that
   * search PATH.
   */
  readonly recordings?: { readonly media?: RecordingMedia };
  /** Render Jobs. The launcher defaults to forked Render Workers using FFmpeg on PATH. */
  readonly renders?: { readonly launcher?: RenderWorkerLauncher; readonly timeoutMs?: number };
  /** Subject tracking for automatic reframing. Defaults to FFmpeg found on PATH. */
  readonly reframe?: { readonly tracker?: SubjectTracker; readonly timeoutMs?: number };
  /**
   * File operations for snapshot writes. Defaults to Node's filesystem; integration tests
   * substitute failing implementations to simulate interrupted writes.
   */
  readonly snapshotFileSystem?: AtomicWriteFileSystem;
  /** Transcription providers and timing. Without providers, transcription is unavailable. */
  readonly transcription?: Omit<
    TranscriptionServiceOptions,
    "storage" | "publisher" | "projects" | "mediaJobs" | "now" | "createId" | "logger"
  >;
  /** AI planning providers. Without providers, AI planning is unavailable. */
  readonly ai?: Omit<
    AiPlanServiceOptions,
    "storage" | "publisher" | "projects" | "now" | "createId" | "logger"
  >;
  /**
   * MCP Server Registry. Credentials go to `secrets`, which defaults to an in-memory
   * store (lost on restart); the application passes the system credential store.
   */
  readonly mcp?: {
    readonly secrets?: SecretStore;
    readonly connectTimeoutMs?: number;
    readonly toolCallTimeoutMs?: number;
    /** Replaces the SDK transports, for tests. */
    readonly createTransport?: McpServiceOptions["createTransport"];
  };
  /** Media link signing; tests fix the key and clock. */
  readonly mediaAccess?: { readonly key?: Buffer; readonly ttlMs?: number };
  /**
   * Enables the persistent media job queue (proxies, thumbnails, waveforms, audio
   * extraction) and its routes. Without it, no derived media is created.
   */
  readonly mediaJobs?: ProjectMediaJobOptions;
}

export type ProjectMediaJobOptions = Omit<
  MediaJobServiceOptions,
  "storage" | "publisher" | "projects" | "now" | "createId" | "logger"
>;

export interface ProjectApi {
  /** Pass as `LocalServiceOptions.routes`. Creates the service and outbox publisher. */
  readonly routes: (context: LocalServiceContext) => readonly LocalServiceRoute[];
  /** Attaches the project events WebSocket endpoint to a started service. */
  attachEventStream(handle: LocalServiceHandle): void;
  /** Available after `routes` has run. */
  readonly service: ProjectService;
  readonly publisher: OutboxPublisher;
  readonly autosave: AutosaveService;
  /** Clean-shutdown marker and crash-recovery offers. */
  readonly recovery: RecoveryService;
  /** The media job queue, when `mediaJobs` options were given. */
  readonly mediaJobs: MediaJobService | undefined;
  readonly transcription: TranscriptionService;
  readonly aiPlans: AiPlanService;
  readonly mcp: McpService;
  readonly toolCalls: ToolCallService;
  readonly renders: RenderJobService;
}

/** Wires the Project REST routes, the outbox publisher, and the events WebSocket together. */
export function createProjectApi(options: ProjectApiOptions = {}): ProjectApi {
  let service: ProjectService | undefined;
  let publisher: OutboxPublisher | undefined;
  let autosave: AutosaveService | undefined;
  let recovery: RecoveryService | undefined;
  let mediaJobs: MediaJobService | undefined;
  let transcription: TranscriptionService | undefined;
  let aiPlans: AiPlanService | undefined;
  let mcp: McpService | undefined;
  let toolCalls: ToolCallService | undefined;
  let renders: RenderJobService | undefined;
  let stream: ProjectEventStream | undefined;

  function requireCreated<T>(value: T | undefined): T {
    if (value === undefined) {
      throw new Error("The project API routes have not been created yet.");
    }
    return value;
  }

  return {
    routes(context) {
      const {
        autosave: autosaveOptions,
        snapshotFileSystem,
        mediaJobs: mediaJobOptions,
        mediaAccess: mediaAccessOptions,
        transcription: transcriptionOptions,
        ai: aiOptions,
        mcp: mcpOptions,
        ...serviceOptions
      } = options;
      publisher = new OutboxPublisher(context.storage.database, {
        logger: context.logger,
        ...(options.now === undefined ? {} : { now: options.now }),
      });
      const snapshots = new ProjectSnapshotStore(
        context.storage,
        snapshotFileSystem === undefined ? {} : { fs: snapshotFileSystem },
      );
      autosave = new AutosaveService({
        storage: context.storage,
        publisher,
        snapshots,
        readHead: (projectId) => requireCreated(service).loadProject(projectId),
        logger: context.logger,
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.createId === undefined ? {} : { createId: options.createId }),
        ...autosaveOptions,
      });
      service = new ProjectService({
        storage: context.storage,
        publisher,
        snapshots,
        autosave,
        ...serviceOptions,
        onAssetsImported: (projectId, assets) => {
          mediaJobs?.enqueueDerivedMedia(projectId, assets);
        },
      });
      if (mediaJobOptions !== undefined) {
        mediaJobs = new MediaJobService({
          storage: context.storage,
          publisher,
          projects: service,
          logger: context.logger,
          mediaRoots: options.assetImport?.mediaRoots ?? [],
          ...(options.now === undefined ? {} : { now: options.now }),
          ...(options.createId === undefined ? {} : { createId: options.createId }),
          ...mediaJobOptions,
        });
      }

      // Events committed before an unclean exit had no subscribers to reach; publish them
      // now so they are not delivered as new to the next connection.
      publisher.drain();

      recovery = new RecoveryService({
        storage: context.storage,
        publisher,
        snapshots,
        logger: context.logger,
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.createId === undefined ? {} : { createId: options.createId }),
      });
      // Hooks run in reverse order, so the clean-shutdown marker is written last, after
      // pending autosaves are flushed and while the database is still open.
      const recoveryService = recovery;
      context.registerShutdownHook(() => recoveryService.close());
      const mediaJobService = mediaJobs;
      // Media jobs start after crash recovery has examined the projects, so recovered
      // interrupted jobs never race the recovery analysis.
      void recoveryService.start().then(() => mediaJobService?.start());

      context.registerShutdownHook(async () => {
        // Pending autosaves are written while the database and subscribers are still open.
        await autosave?.close();
        await stream?.close();
        publisher?.close();
      });
      if (mediaJobService !== undefined) {
        // Registered last so it runs first: workers stop before autosaves are flushed.
        context.registerShutdownHook(() => mediaJobService.close());
      }

      const projectService = service;
      const transcriptions = new TranscriptionService({
        storage: context.storage,
        publisher,
        projects: projectService,
        mediaJobs: mediaJobService,
        logger: context.logger,
        providers: [],
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.createId === undefined ? {} : { createId: options.createId }),
        ...transcriptionOptions,
      });
      transcription = transcriptions;
      transcriptions.start();
      // Registered last so it runs first: transcriptions stop before media jobs and autosave.
      context.registerShutdownHook(() => transcriptions.close());
      const plans = new AiPlanService({
        storage: context.storage,
        publisher,
        projects: projectService,
        logger: context.logger,
        providers: [],
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.createId === undefined ? {} : { createId: options.createId }),
        ...aiOptions,
      });
      aiPlans = plans;
      plans.start();
      context.registerShutdownHook(() => plans.close());
      const mcpService = new McpService({
        storage: context.storage,
        projects: projectService,
        secrets: mcpOptions?.secrets ?? new MemorySecretStore(),
        logger: context.logger,
        ...(mcpOptions?.connectTimeoutMs === undefined
          ? {}
          : { connectTimeoutMs: mcpOptions.connectTimeoutMs }),
        ...(mcpOptions?.createTransport === undefined
          ? {}
          : { createTransport: mcpOptions.createTransport }),
        ...(options.now === undefined ? {} : { now: options.now }),
      });
      mcp = mcpService;
      context.registerShutdownHook(() => mcpService.close());
      const toolCallService = new ToolCallService({
        storage: context.storage,
        publisher,
        projects: projectService,
        mcp: mcpService,
        plans,
        logger: context.logger,
        ...(mcpOptions?.toolCallTimeoutMs === undefined
          ? {}
          : { timeoutMs: mcpOptions.toolCallTimeoutMs }),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.createId === undefined ? {} : { createId: options.createId }),
      });
      toolCalls = toolCallService;
      toolCallService.start();
      // Registered after the MCP service so it runs first: calls stop before connections close.
      context.registerShutdownHook(() => toolCallService.close());
      const renderService = new RenderJobService({
        storage: context.storage,
        publisher,
        projects: projectService,
        launcher: options.renders?.launcher ?? createForkedRenderWorkerLauncher(),
        mediaRoots: options.assetImport?.mediaRoots ?? [],
        logger: context.logger,
        ...(options.renders?.timeoutMs === undefined
          ? {}
          : { timeoutMs: options.renders.timeoutMs }),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.createId === undefined ? {} : { createId: options.createId }),
      });
      renders = renderService;
      renderService.start();
      // Registered late so it runs early: workers stop before storage closes.
      context.registerShutdownHook(() => renderService.close());
      const media = new MediaAccess({
        storagePaths: context.storage.paths,
        mediaRoots: options.assetImport?.mediaRoots ?? [],
        loadAsset: (projectId, assetId) => projectService.loadProject(projectId).assets[assetId],
        loadRenderFile: (projectId, renderId) =>
          renderService.completedFileName(projectId, renderId),
        loadDerived: (projectId, assetId, kind) =>
          mediaJobService?.latestOutputUri(projectId, assetId, kind),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...mediaAccessOptions,
      });

      return [
        ...projectRoutes(service),
        ...mediaRoutes(media),
        ...fontRoutes(),
        ...brandKitRoutes(new BrandKitStore(context.storage.paths.dataRoot)),
        ...fileBrowserRoutes(new FileBrowser(options.assetImport?.mediaRoots ?? [])),
        ...transcriptionRoutes(transcriptions),
        ...aiRoutes(plans),
        ...mcpRoutes(mcpService, toolCallService),
        ...renderRoutes(renderService, media),
        ...reframeRoutes(
          new ReframeService({
            storage: context.storage,
            projects: projectService,
            mediaRoots: options.assetImport?.mediaRoots ?? [],
            logger: context.logger,
            tracker:
              options.reframe?.tracker ??
              ((request) => trackSubjectWithFfmpeg(createMediaProcessAdapters(), request)),
            ...(options.reframe?.timeoutMs === undefined
              ? {}
              : { timeoutMs: options.reframe.timeoutMs }),
          }),
        ),
        ...recordingRoutes(
          new RecordingService({
            storagePaths: context.storage.paths,
            projects: projectService,
            media: options.recordings?.media ?? createMediaProcessAdapters(),
            ...(options.now === undefined ? {} : { now: options.now }),
          }),
        ),
        ...frameRoutes(
          new FrameService({
            storagePaths: context.storage.paths,
            projects: projectService,
            media: options.recordings?.media ?? createMediaProcessAdapters(),
            mediaRoots: options.assetImport?.mediaRoots ?? [],
          }),
        ),
        ...slidesRoutes(
          new SlidesService({
            storagePaths: context.storage.paths,
            projects: projectService,
            mediaRoots: options.assetImport?.mediaRoots ?? [],
          }),
        ),
        ...equationRoutes(
          new EquationService({ storagePaths: context.storage.paths, projects: projectService }),
        ),
        ...privacyRoutes(
          new PrivacyScanService({
            storagePaths: context.storage.paths,
            projects: projectService,
            media: options.recordings?.media ?? createMediaProcessAdapters(),
            mediaRoots: options.assetImport?.mediaRoots ?? [],
            ...(options.privacyReader === undefined ? {} : { createReader: options.privacyReader }),
          }),
        ),
        ...audioCleanupRoutes(
          new AudioCleanupService({
            storagePaths: context.storage.paths,
            projects: projectService,
            media: options.recordings?.media ?? createMediaProcessAdapters(),
            mediaRoots: options.assetImport?.mediaRoots ?? [],
          }),
        ),
        ...loudnessRoutes(
          new LoudnessService({
            storagePaths: context.storage.paths,
            projects: projectService,
            media: options.recordings?.media ?? createMediaProcessAdapters(),
            mediaRoots: options.assetImport?.mediaRoots ?? [],
          }),
        ),
        ...recoveryRoutes(recoveryService),
        ...(mediaJobService === undefined ? [] : mediaJobRoutes(mediaJobService)),
      ];
    },

    attachEventStream(handle) {
      if (stream !== undefined) {
        throw new Error("The project event stream is already attached.");
      }
      const projectService = requireCreated(service);
      stream = attachProjectEventStream({
        httpServer: handle.httpServer,
        originPolicy: handle.originPolicy,
        sessionToken: handle.sessionToken,
        publisher: requireCreated(publisher),
        isShuttingDown: handle.isShuttingDown,
        projectExists: (projectId) => projectService.projectExists(projectId),
      });
    },

    get service() {
      return requireCreated(service);
    },

    get publisher() {
      return requireCreated(publisher);
    },

    get autosave() {
      return requireCreated(autosave);
    },

    get recovery() {
      return requireCreated(recovery);
    },

    get mediaJobs() {
      return mediaJobs;
    },

    get transcription() {
      return requireCreated(transcription);
    },

    get aiPlans() {
      return requireCreated(aiPlans);
    },

    get mcp() {
      return requireCreated(mcp);
    },
    get toolCalls() {
      return requireCreated(toolCalls);
    },
    get renders() {
      return requireCreated(renders);
    },
  };
}

/** Starts the local service with the Project API and its events WebSocket endpoint. */
export async function startProjectService(
  options: Omit<LocalServiceOptions, "routes">,
  apiOptions: ProjectApiOptions = {},
): Promise<{ handle: LocalServiceHandle; api: ProjectApi }> {
  const api = createProjectApi(apiOptions);
  const handle = await startLocalService({ ...options, routes: api.routes });
  api.attachEventStream(handle);
  // Recovery analysis never rejects; waiting lets callers report offers right away.
  await api.recovery.start();
  await api.mediaJobs?.start();
  return { handle, api };
}
