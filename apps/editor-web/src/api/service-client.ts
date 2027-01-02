import {
  ApplyCommandRequestV1Schema,
  CONTRACT_SCHEMA_VERSION,
  CreateProjectRequestV1Schema,
  HistoryRequestV1Schema,
  ImportAssetsRequestV1Schema,
  ImportSlidesRequestV1Schema,
  BrandKitResponseV1Schema,
  PrivacyScanRequestV1Schema,
  RenderEquationRequestV1Schema,
  PrivacyScanResponseV1Schema,
  type PrivacyScanRequestV1,
  type PrivacyScanResponseV1,
  SaveBrandKitRequestV1Schema,
  type BrandKitV1,
  CaptureFrameRequestV1Schema,
  CleanAudioRequestV1Schema,
  type CleanAudioRequestV1,
  LoudnessV1Schema,
  MeasureLoudnessRequestV1Schema,
  ImportAssetsResponseV1Schema,
  MediaUrlResponseV1Schema,
  DerivedMediaUrlResponseV1Schema,
  FileListingResponseV1Schema,
  AiDisclosureResponseV1Schema,
  AiProvidersResponseV1Schema,
  CreateAiDisclosureRequestV1Schema,
  CreateEditPlanRequestV1Schema,
  EditPlanDecisionRequestV1Schema,
  EditPlanDecisionResponseV1Schema,
  EditPlanListResponseV1Schema,
  EditPlanResponseV1Schema,
  CreateTranscriptionConsentRequestV1Schema,
  CreateTranscriptionRequestV1Schema,
  TranscriptionConsentResponseV1Schema,
  TranscriptionListResponseV1Schema,
  TranscriptionProvidersResponseV1Schema,
  TranscriptionResponseV1Schema,
  type AiDisclosureResponseV1,
  type AiProviderInfoV1,
  type EditPlanDecisionResponseV1,
  type EditPlanV1,
  type TimeRange,
  type TranscriptionConsentResponseV1,
  type TranscriptionProviderInfoV1,
  type TranscriptionV1,
  ReframeClipRequestV1Schema,
  MediaJobActionRequestV1Schema,
  MediaJobListResponseV1Schema,
  MediaJobResponseV1Schema,
  type MediaJobV1,
  CreateRenderRequestV1Schema,
  ExportOptionsResponseV1Schema,
  RenderFileUrlResponseV1Schema,
  RenderJobListResponseV1Schema,
  RenderJobResponseV1Schema,
  type CreateRenderRequestV1,
  type ExportOptionsResponseV1,
  type RenderFileUrlResponseV1,
  type RenderJobV1,
  type ReframeClipRequestV1,
  CreateMcpServerRequestV1Schema,
  McpActionRequestV1Schema,
  McpConsentRequestV1Schema,
  McpProjectServerListResponseV1Schema,
  McpProjectServerResponseV1Schema,
  McpServerResponseV1Schema,
  ToolCallDecisionRequestV1Schema,
  ToolCallListResponseV1Schema,
  ToolCallResponseV1Schema,
  type CreateMcpServerRequestV1,
  type McpProjectServerV1,
  type McpServerV1,
  type ToolCallRecordV1,
  RecoveryDecisionRequestV1Schema,
  SaveProjectRequestV1Schema,
  type CommandEnvelopeV1,
  type ImportAssetsResponseV1,
  type LoudnessV1,
  type MediaUrlResponseV1,
  type DerivedMediaUrlResponseV1,
  type FileListingResponseV1,
  type ProjectSnapshotV1,
} from "@opencut/contracts";
import { z } from "zod";

import { CLIENT_ERROR_CODES, clientError, parseErrorBody, ServiceError } from "./errors.js";
import {
  DeleteProjectResponseSchema,
  ProjectListResponseSchema,
  RestoreProjectResponseSchema,
  TrashListResponseSchema,
  TrashProjectResponseSchema,
  ProjectSnapshotResponseSchema,
  RecoveryDecisionResponseSchema,
  RecoveryStateResponseSchema,
  SaveProjectResponseSchema,
  WaveformPeaksSchema,
  type ProjectSummary,
  type TrashedProjectSummary,
  type RecoveryDecisionResponse,
  type RecoveryStateResponse,
  type SaveProjectResponse,
  type WaveformPeaks,
} from "./responses.js";

/** WebSocket subprotocol announcing the event contract version. */
export const EVENTS_PROTOCOL = "opencut.events.v1";
/**
 * Browsers cannot set headers on WebSocket handshakes, so the session token travels as a
 * second subprotocol instead of a query string, which would leak into logs and history.
 */
export const SESSION_PROTOCOL_PREFIX = "opencut.session.";

/** How long saving a voice-over recording may take. */
const RECORDING_UPLOAD_TIMEOUT_MS = 120_000;

export interface ServiceClientOptions {
  /** Absolute loopback origin of the local service, e.g. `http://127.0.0.1:4310`. */
  baseUrl: string;
  /** Per-launch session token issued by the local service. */
  sessionToken: string;
  fetch?: typeof globalThis.fetch;
  createId?: () => string;
  timeoutMs?: number;
}

export interface CreateProjectInput {
  name: string;
  autosaveInactivityMs: number;
}

export interface HistoryInput {
  expectedRevision: number;
  idempotencyKey: string;
}

export interface ImportAssetsInput {
  /** Absolute local paths or file: URIs. */
  sourceUris: string[];
  idempotencyKey: string;
}

export interface TranscriptionConsentInput {
  providerId: string;
  assetId: string;
  /** Source ranges; empty means the whole asset. */
  ranges: TimeRange[];
  idempotencyKey: string;
}

export interface AiDisclosureInput {
  providerId: string;
  selectedRanges: TimeRange[];
  idempotencyKey: string;
}

export interface CreateAiPlanInput {
  request: string;
  expectedRevision: number;
  selectedRanges: TimeRange[];
  disclosureRecordId: string;
  idempotencyKey: string;
}

export interface AiDecisionInput {
  decisions: { itemId: string; decision: "approved" | "rejected" }[];
  expectedRevision: number;
  idempotencyKey: string;
}

export interface StartTranscriptionInput {
  assetId: string;
  ranges: TimeRange[];
  language: string;
  consentRecordId: string;
  idempotencyKey: string;
}

export type CreateMcpServerInput = Omit<CreateMcpServerRequestV1, "schemaVersion">;

export type ReframeClipInput = Omit<ReframeClipRequestV1, "schemaVersion">;
export type CreateRenderInput = Omit<CreateRenderRequestV1, "schemaVersion">;

export interface McpConsentInput {
  decision: "grant" | "revoke";
  idempotencyKey: string;
}

export interface ToolCallDecisionInput {
  decision: "approved" | "denied";
  idempotencyKey: string;
}

export interface EventsEndpoint {
  url: string;
  protocols: string[];
}

export interface ServiceClient {
  listProjects(): Promise<ProjectSummary[]>;
  createProject(input: CreateProjectInput): Promise<ProjectSnapshotV1>;
  /** Projects in the trash, most recently trashed first. */
  listTrash(): Promise<TrashedProjectSummary[]>;
  /** Moves a Project to the trash; fails with PROJECT_BUSY while its work is running. */
  trashProject(projectId: string): Promise<void>;
  /** Takes a Project out of the trash. */
  restoreProject(projectId: string): Promise<ProjectSummary>;
  /** Deletes a trashed Project and OpenCut's files for it. Imported media is kept. */
  deleteProjectPermanently(projectId: string): Promise<void>;
  loadProject(projectId: string): Promise<ProjectSnapshotV1>;
  /** Per-file results; rejected files do not fail the request. */
  importAssets(projectId: string, input: ImportAssetsInput): Promise<ImportAssetsResponseV1>;
  /**
   * Saves a voice-over recording (audio/webm or audio/ogg) in the Project and imports it.
   * Answers like an import, with the new asset accepted.
   */
  /** Uploads a voice-over (the default), screen or camera recording and imports it. */
  uploadRecording(
    projectId: string,
    recording: Blob,
    kind?: "voice" | "screen" | "camera",
  ): Promise<ImportAssetsResponseV1>;
  /** Measures the loudness of part of an asset (its sound), for levelling. */
  measureLoudness(
    projectId: string,
    assetId: string,
    sourceStartUs: number,
    sourceDurationUs: number,
  ): Promise<LoudnessV1>;
  /** Makes a copy of a file with cleaner sound and imports it. */
  cleanAudio(
    projectId: string,
    input: Omit<CleanAudioRequestV1, "schemaVersion">,
  ): Promise<ImportAssetsResponseV1>;
  /** Makes a picture of a LaTeX equation in the Project and imports it. */
  renderEquation(projectId: string, latex: string, color: string): Promise<ImportAssetsResponseV1>;
  /** Reads the text in part of a video and reports what looks private. */
  scanPrivacy(
    projectId: string,
    input: Omit<PrivacyScanRequestV1, "schemaVersion">,
  ): Promise<PrivacyScanResponseV1>;
  /** The brand kit kept for this computer, or null before one is saved. */
  getBrandKit(): Promise<BrandKitV1 | null>;
  /** Replaces the brand kit (null removes it). */
  saveBrandKit(brandKit: BrandKitV1 | null): Promise<void>;
  /** Draws each page of a PDF as a picture in the Project and imports them in page order. */
  importSlides(projectId: string, sourceUri: string): Promise<ImportAssetsResponseV1>;
  /** Saves one frame of a video asset as a picture in the Project and imports it. */
  captureFrame(
    projectId: string,
    assetId: string,
    sourceTimeUs: number,
  ): Promise<ImportAssetsResponseV1>;
  /** A short-lived, same-origin link that media elements can load for one asset. */
  getMediaUrl(projectId: string, assetId: string): Promise<MediaUrlResponseV1>;
  /** A signed link to the asset's generated thumbnail; fails with 404 before it exists. */
  getThumbnailUrl(projectId: string, assetId: string): Promise<DerivedMediaUrlResponseV1>;
  /** A signed link to the asset's waveform peaks; fails with 404 before they exist. */
  getWaveformUrl(projectId: string, assetId: string): Promise<DerivedMediaUrlResponseV1>;
  /** The import folders, or one folder inside them, for the file picker. */
  listFiles(path: string | null): Promise<FileListingResponseV1>;
  /** The asset's waveform peaks, validated; fails with 404 before they exist. */
  getWaveform(projectId: string, assetId: string): Promise<WaveformPeaks>;
  listTranscriptionProviders(): Promise<TranscriptionProviderInfoV1[]>;
  /** Records what would be sent; nothing is sent until startTranscription. */
  createTranscriptionConsent(
    projectId: string,
    input: TranscriptionConsentInput,
  ): Promise<TranscriptionConsentResponseV1>;
  startTranscription(projectId: string, input: StartTranscriptionInput): Promise<TranscriptionV1>;
  listTranscriptions(projectId: string): Promise<TranscriptionV1[]>;
  listAiProviders(): Promise<AiProviderInfoV1[]>;
  /** Records what would be sent to an AI service. Nothing is sent. */
  createAiDisclosure(projectId: string, input: AiDisclosureInput): Promise<AiDisclosureResponseV1>;
  createAiPlan(projectId: string, input: CreateAiPlanInput): Promise<EditPlanV1>;
  listAiPlans(projectId: string): Promise<EditPlanV1[]>;
  decideAiPlan(
    projectId: string,
    planId: string,
    input: AiDecisionInput,
  ): Promise<EditPlanDecisionResponseV1>;
  /** Configured MCP Servers with this Project's consent and connection state. */
  listMcpServers(projectId: string): Promise<McpProjectServerV1[]>;
  /** Credentials in the input are stored in the system credential store, never returned. */
  createMcpServer(input: CreateMcpServerInput): Promise<McpServerV1>;
  removeMcpServer(serverId: string, idempotencyKey: string): Promise<void>;
  decideMcpConsent(
    projectId: string,
    serverId: string,
    input: McpConsentInput,
  ): Promise<McpProjectServerV1>;
  discoverMcpTools(
    projectId: string,
    serverId: string,
    idempotencyKey: string,
  ): Promise<McpProjectServerV1>;
  listToolCalls(projectId: string): Promise<ToolCallRecordV1[]>;
  decideToolCall(
    projectId: string,
    callId: string,
    input: ToolCallDecisionInput,
  ): Promise<ToolCallRecordV1>;
  cancelToolCall(
    projectId: string,
    callId: string,
    idempotencyKey: string,
  ): Promise<ToolCallRecordV1>;
  listMediaJobs(projectId: string): Promise<MediaJobV1[]>;
  /** Retries or cancels a derived-media job (preview copy, thumbnail, waveform). */
  mediaJobAction(projectId: string, jobId: string, action: "retry" | "cancel"): Promise<MediaJobV1>;
  getExportOptions(projectId: string): Promise<ExportOptionsResponseV1>;
  /** The bytes of a Bundled Font file (public, the same files the Preview loads). */
  getFontFile(file: string): Promise<ArrayBuffer>;
  /** Queues an export of the revision the Creator saw. */
  createRender(projectId: string, input: CreateRenderInput): Promise<RenderJobV1>;
  listRenders(projectId: string): Promise<RenderJobV1[]>;
  cancelRender(projectId: string, renderId: string): Promise<RenderJobV1>;
  /** A short-lived same-origin link to a finished export. */
  getRenderFileUrl(
    projectId: string,
    renderId: string,
    download: boolean,
  ): Promise<RenderFileUrlResponseV1>;
  /** Follows the designated subject and applies the crop and flags as one edit. */
  reframeClip(projectId: string, input: ReframeClipInput): Promise<ProjectSnapshotV1>;
  applyCommand(projectId: string, envelope: CommandEnvelopeV1): Promise<ProjectSnapshotV1>;
  undo(projectId: string, input: HistoryInput): Promise<ProjectSnapshotV1>;
  redo(projectId: string, input: HistoryInput): Promise<ProjectSnapshotV1>;
  save(projectId: string, input: HistoryInput): Promise<SaveProjectResponse>;
  /** Crash-recovery offers of the current service launch. */
  getRecovery(): Promise<RecoveryStateResponse>;
  decideRecovery(
    projectId: string,
    input: RecoveryDecisionInput,
  ): Promise<RecoveryDecisionResponse>;
  eventsEndpoint(projectId: string): EventsEndpoint;
}

export interface RecoveryDecisionInput {
  decision: "accept" | "dismiss";
  idempotencyKey: string;
}

const DEFAULT_TIMEOUT_MS = 15_000;

function defaultCreateId(): string {
  return globalThis.crypto.randomUUID();
}

function validateRequest<S extends z.ZodTypeAny>(schema: S, body: unknown): z.infer<S> {
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    throw clientError(
      CLIENT_ERROR_CODES.invalidRequest,
      "The request could not be sent because it is not valid.",
      parsed.error.issues.map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`),
    );
  }
  return parsed.data as z.infer<S>;
}

export function createServiceClient(options: ServiceClientOptions): ServiceClient {
  const baseUrl = new URL(options.baseUrl);
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const createId = options.createId ?? defaultCreateId;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  function projectPath(projectId: string, suffix = ""): string {
    return `/api/projects/${encodeURIComponent(projectId)}${suffix}`;
  }

  async function request<S extends z.ZodTypeAny>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    path: string,
    responseSchema: S,
    body?: unknown,
    idempotencyKey?: string,
    requestTimeoutMs: number = timeoutMs,
  ): Promise<z.infer<S>> {
    const headers: Record<string, string> = {
      Accept: "application/json",
      Authorization: `Bearer ${options.sessionToken}`,
    };
    // A Blob (an uploaded recording) is sent as it is, with its own type.
    const upload = body instanceof Blob ? body : null;
    if (upload !== null) headers["Content-Type"] = upload.type || "application/octet-stream";
    else if (body !== undefined) headers["Content-Type"] = "application/json";
    if (method !== "GET") headers["Idempotency-Key"] = idempotencyKey ?? createId();

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
    let response: Response;
    try {
      response = await fetchImpl(new URL(path, baseUrl).toString(), {
        method,
        headers,
        body: upload ?? (body === undefined ? null : JSON.stringify(body)),
        credentials: "omit",
        cache: "no-store",
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw clientError(
          CLIENT_ERROR_CODES.requestTimeout,
          `The local service did not respond within ${Math.round(requestTimeoutMs / 1000)} seconds.`,
        );
      }
      if (error instanceof ServiceError) throw error;
      throw clientError(
        CLIENT_ERROR_CODES.networkUnavailable,
        "The local service could not be reached. Check that OpenCut is still running.",
      );
    } finally {
      clearTimeout(timer);
    }

    let payload: unknown = null;
    const text = await response.text();
    if (text.length > 0) {
      try {
        payload = JSON.parse(text) as unknown;
      } catch {
        payload = null;
      }
    }

    if (!response.ok) throw parseErrorBody(payload, response.status);

    const parsed = responseSchema.safeParse(payload);
    if (!parsed.success) {
      throw clientError(
        CLIENT_ERROR_CODES.invalidResponse,
        "The local service sent a response this editor version does not understand.",
      );
    }
    return parsed.data as z.infer<S>;
  }

  async function history(
    projectId: string,
    action: "undo" | "redo",
    input: HistoryInput,
  ): Promise<ProjectSnapshotV1> {
    const body = validateRequest(HistoryRequestV1Schema, {
      schemaVersion: CONTRACT_SCHEMA_VERSION,
      ...input,
    });
    const result = await request(
      "POST",
      projectPath(projectId, `/history/${action}`),
      ProjectSnapshotResponseSchema,
      body,
      input.idempotencyKey,
    );
    return result.snapshot;
  }

  return {
    async listProjects() {
      const result = await request("GET", "/api/projects", ProjectListResponseSchema);
      return result.projects;
    },

    async listTrash() {
      const result = await request("GET", "/api/trash", TrashListResponseSchema);
      return result.projects;
    },

    async trashProject(projectId) {
      await request("POST", projectPath(projectId, "/trash"), TrashProjectResponseSchema);
    },

    async restoreProject(projectId) {
      const result = await request(
        "POST",
        projectPath(projectId, "/restore"),
        RestoreProjectResponseSchema,
      );
      return result.project;
    },

    async deleteProjectPermanently(projectId) {
      await request("DELETE", projectPath(projectId), DeleteProjectResponseSchema);
    },

    async createProject(input) {
      const body = validateRequest(CreateProjectRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        ...input,
      });
      const result = await request("POST", "/api/projects", ProjectSnapshotResponseSchema, body);
      return result.snapshot;
    },

    async loadProject(projectId) {
      const result = await request("GET", projectPath(projectId), ProjectSnapshotResponseSchema);
      return result.snapshot;
    },

    async getMediaUrl(projectId, assetId) {
      return request(
        "GET",
        projectPath(projectId, `/assets/${encodeURIComponent(assetId)}/media-url`),
        MediaUrlResponseV1Schema,
      );
    },

    async getThumbnailUrl(projectId, assetId) {
      return request(
        "GET",
        projectPath(projectId, `/assets/${encodeURIComponent(assetId)}/thumbnail-url`),
        DerivedMediaUrlResponseV1Schema,
      );
    },

    async getWaveformUrl(projectId, assetId) {
      return request(
        "GET",
        projectPath(projectId, `/assets/${encodeURIComponent(assetId)}/waveform-url`),
        DerivedMediaUrlResponseV1Schema,
      );
    },

    async listFiles(path) {
      const query = path === null ? "" : `?path=${encodeURIComponent(path)}`;
      return request("GET", `/api/files${query}`, FileListingResponseV1Schema);
    },

    async getWaveform(projectId, assetId) {
      const link = await request(
        "GET",
        projectPath(projectId, `/assets/${encodeURIComponent(assetId)}/waveform-url`),
        DerivedMediaUrlResponseV1Schema,
      );
      // The signed link is same-origin; the session token it also carries is ignored there.
      return request("GET", link.url, WaveformPeaksSchema);
    },

    async listTranscriptionProviders() {
      const result = await request(
        "GET",
        "/api/transcription/providers",
        TranscriptionProvidersResponseV1Schema,
      );
      return result.providers;
    },

    async createTranscriptionConsent(projectId, input) {
      const body = validateRequest(CreateTranscriptionConsentRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        ...input,
      });
      return request(
        "POST",
        projectPath(projectId, "/transcription-consents"),
        TranscriptionConsentResponseV1Schema,
        body,
        input.idempotencyKey,
      );
    },

    async startTranscription(projectId, input) {
      const body = validateRequest(CreateTranscriptionRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        ...input,
      });
      const result = await request(
        "POST",
        projectPath(projectId, "/transcriptions"),
        TranscriptionResponseV1Schema,
        body,
        input.idempotencyKey,
      );
      return result.transcription;
    },

    async listAiProviders() {
      const result = await request("GET", "/api/ai/providers", AiProvidersResponseV1Schema);
      return result.providers;
    },

    async createAiDisclosure(projectId, input) {
      const body = validateRequest(CreateAiDisclosureRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        ...input,
      });
      return request(
        "POST",
        projectPath(projectId, "/ai/disclosures"),
        AiDisclosureResponseV1Schema,
        body,
        input.idempotencyKey,
      );
    },

    async createAiPlan(projectId, input) {
      const body = validateRequest(CreateEditPlanRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        ...input,
      });
      const result = await request(
        "POST",
        projectPath(projectId, "/ai/plans"),
        EditPlanResponseV1Schema,
        body,
        input.idempotencyKey,
      );
      return result.plan;
    },

    async listAiPlans(projectId) {
      const result = await request(
        "GET",
        projectPath(projectId, "/ai/plans"),
        EditPlanListResponseV1Schema,
      );
      return result.plans;
    },

    async decideAiPlan(projectId, planId, input) {
      const body = validateRequest(EditPlanDecisionRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        ...input,
      });
      return request(
        "POST",
        projectPath(projectId, `/ai/plans/${encodeURIComponent(planId)}/decisions`),
        EditPlanDecisionResponseV1Schema,
        body,
        input.idempotencyKey,
      );
    },

    async listTranscriptions(projectId) {
      const result = await request(
        "GET",
        projectPath(projectId, "/transcriptions"),
        TranscriptionListResponseV1Schema,
      );
      return result.transcriptions;
    },

    async importAssets(projectId, input) {
      const body = validateRequest(ImportAssetsRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        ...input,
      });
      return request(
        "POST",
        projectPath(projectId, "/assets"),
        ImportAssetsResponseV1Schema,
        body,
        input.idempotencyKey,
      );
    },

    async uploadRecording(projectId, recording, kind = "voice") {
      // Saving copies the sound once with FFmpeg, so long recordings get more time.
      return request(
        "POST",
        projectPath(projectId, kind === "voice" ? "/recordings" : `/recordings?kind=${kind}`),
        ImportAssetsResponseV1Schema,
        recording,
        undefined,
        Math.max(timeoutMs, RECORDING_UPLOAD_TIMEOUT_MS),
      );
    },

    async measureLoudness(projectId, assetId, sourceStartUs, sourceDurationUs) {
      const body = validateRequest(MeasureLoudnessRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        assetId,
        sourceStartUs,
        sourceDurationUs,
      });
      // Measuring reads the whole range once, so long clips get more time.
      return request(
        "POST",
        projectPath(projectId, "/loudness"),
        LoudnessV1Schema,
        body,
        undefined,
        Math.max(timeoutMs, RECORDING_UPLOAD_TIMEOUT_MS),
      );
    },

    async cleanAudio(projectId, input) {
      const body = validateRequest(CleanAudioRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        ...input,
      });
      // Cleaning goes through the whole file twice, so long lectures get more time.
      return request(
        "POST",
        projectPath(projectId, "/audio-cleanup"),
        ImportAssetsResponseV1Schema,
        body,
        undefined,
        Math.max(timeoutMs, RECORDING_UPLOAD_TIMEOUT_MS),
      );
    },

    async renderEquation(projectId, latex, color) {
      const body = validateRequest(RenderEquationRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        latex,
        color,
      });
      return request(
        "POST",
        projectPath(projectId, "/equations"),
        ImportAssetsResponseV1Schema,
        body,
      );
    },

    async scanPrivacy(projectId, input) {
      const body = validateRequest(PrivacyScanRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        ...input,
      });
      // Reading a long recording's text takes a while: about a second per changed frame.
      return request(
        "POST",
        projectPath(projectId, "/privacy-scan"),
        PrivacyScanResponseV1Schema,
        body,
        undefined,
        Math.max(timeoutMs, 60 * 60 * 1000),
      );
    },

    async getBrandKit() {
      return (await request("GET", "/api/brand-kit", BrandKitResponseV1Schema)).brandKit;
    },

    async saveBrandKit(brandKit) {
      const body = validateRequest(SaveBrandKitRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        brandKit,
      });
      await request("PUT", "/api/brand-kit", BrandKitResponseV1Schema, body);
    },

    async importSlides(projectId, sourceUri) {
      const body = validateRequest(ImportSlidesRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        sourceUri,
      });
      // A long deck takes a while to draw, so it gets as long as an upload.
      return request(
        "POST",
        projectPath(projectId, "/slides"),
        ImportAssetsResponseV1Schema,
        body,
        undefined,
        Math.max(timeoutMs, RECORDING_UPLOAD_TIMEOUT_MS),
      );
    },

    async captureFrame(projectId, assetId, sourceTimeUs) {
      const body = validateRequest(CaptureFrameRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        assetId,
        sourceTimeUs,
      });
      return request("POST", projectPath(projectId, "/frames"), ImportAssetsResponseV1Schema, body);
    },

    async listMcpServers(projectId) {
      const result = await request(
        "GET",
        projectPath(projectId, "/mcp/servers"),
        McpProjectServerListResponseV1Schema,
      );
      return result.servers;
    },

    async createMcpServer(input) {
      const body = validateRequest(CreateMcpServerRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        ...input,
      });
      const result = await request(
        "POST",
        "/api/mcp/servers",
        McpServerResponseV1Schema,
        body,
        input.idempotencyKey,
      );
      return result.server;
    },

    async removeMcpServer(serverId, idempotencyKey) {
      await request(
        "DELETE",
        `/api/mcp/servers/${encodeURIComponent(serverId)}`,
        z.null(),
        undefined,
        idempotencyKey,
      );
    },

    async decideMcpConsent(projectId, serverId, input) {
      const body = validateRequest(McpConsentRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        ...input,
      });
      const result = await request(
        "POST",
        projectPath(projectId, `/mcp/servers/${encodeURIComponent(serverId)}/consent`),
        McpProjectServerResponseV1Schema,
        body,
        input.idempotencyKey,
      );
      return result.server;
    },

    async discoverMcpTools(projectId, serverId, idempotencyKey) {
      const body = validateRequest(McpActionRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        idempotencyKey,
      });
      const result = await request(
        "POST",
        projectPath(projectId, `/mcp/servers/${encodeURIComponent(serverId)}/discover`),
        McpProjectServerResponseV1Schema,
        body,
        idempotencyKey,
      );
      return result.server;
    },

    async listToolCalls(projectId) {
      const result = await request(
        "GET",
        projectPath(projectId, "/mcp/tool-calls"),
        ToolCallListResponseV1Schema,
      );
      return result.toolCalls;
    },

    async decideToolCall(projectId, callId, input) {
      const body = validateRequest(ToolCallDecisionRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        ...input,
      });
      const result = await request(
        "POST",
        projectPath(projectId, `/mcp/tool-calls/${encodeURIComponent(callId)}/decision`),
        ToolCallResponseV1Schema,
        body,
        input.idempotencyKey,
      );
      return result.toolCall;
    },

    async cancelToolCall(projectId, callId, idempotencyKey) {
      const body = validateRequest(McpActionRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        idempotencyKey,
      });
      const result = await request(
        "POST",
        projectPath(projectId, `/mcp/tool-calls/${encodeURIComponent(callId)}/cancel`),
        ToolCallResponseV1Schema,
        body,
        idempotencyKey,
      );
      return result.toolCall;
    },

    async listMediaJobs(projectId) {
      const result = await request(
        "GET",
        projectPath(projectId, "/media-jobs"),
        MediaJobListResponseV1Schema,
      );
      return result.jobs;
    },

    async mediaJobAction(projectId, jobId, action) {
      const idempotencyKey = createId();
      const body = validateRequest(MediaJobActionRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        idempotencyKey,
      });
      const result = await request(
        "POST",
        projectPath(projectId, `/media-jobs/${encodeURIComponent(jobId)}/${action}`),
        MediaJobResponseV1Schema,
        body,
        idempotencyKey,
      );
      return result.job;
    },

    async getFontFile(file) {
      let response: Response;
      try {
        response = await fetchImpl(
          new URL(`/api/fonts/${encodeURIComponent(file)}`, baseUrl).toString(),
          { method: "GET", credentials: "omit" },
        );
      } catch {
        throw clientError(
          CLIENT_ERROR_CODES.networkUnavailable,
          "The local service could not be reached. Check that OpenCut is still running.",
        );
      }
      if (!response.ok) {
        throw clientError(CLIENT_ERROR_CODES.invalidResponse, "The font could not be loaded.");
      }
      return response.arrayBuffer();
    },

    async getExportOptions(projectId) {
      return request(
        "GET",
        projectPath(projectId, "/export-options"),
        ExportOptionsResponseV1Schema,
      );
    },

    async createRender(projectId, input) {
      const body = validateRequest(CreateRenderRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        ...input,
      });
      const result = await request(
        "POST",
        projectPath(projectId, "/renders"),
        RenderJobResponseV1Schema,
        body,
        input.idempotencyKey,
      );
      return result.render;
    },

    async listRenders(projectId) {
      const result = await request(
        "GET",
        projectPath(projectId, "/renders"),
        RenderJobListResponseV1Schema,
      );
      return result.renders;
    },

    async cancelRender(projectId, renderId) {
      const result = await request(
        "DELETE",
        projectPath(projectId, `/renders/${encodeURIComponent(renderId)}`),
        RenderJobResponseV1Schema,
      );
      return result.render;
    },

    async getRenderFileUrl(projectId, renderId, download) {
      return request(
        "GET",
        projectPath(
          projectId,
          `/renders/${encodeURIComponent(renderId)}/file-url${download ? "?download=1" : ""}`,
        ),
        RenderFileUrlResponseV1Schema,
      );
    },

    async reframeClip(projectId, input) {
      const body = validateRequest(ReframeClipRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        ...input,
      });
      const result = await request(
        "POST",
        projectPath(projectId, "/reframes"),
        ProjectSnapshotResponseSchema,
        body,
        input.idempotencyKey,
      );
      return result.snapshot;
    },

    async applyCommand(projectId, envelope) {
      const body = validateRequest(ApplyCommandRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        envelope,
      });
      const result = await request(
        "POST",
        projectPath(projectId, "/commands"),
        ProjectSnapshotResponseSchema,
        body,
        envelope.idempotencyKey,
      );
      return result.snapshot;
    },

    undo: (projectId, input) => history(projectId, "undo", input),
    redo: (projectId, input) => history(projectId, "redo", input),

    async save(projectId, input) {
      const body = validateRequest(SaveProjectRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        ...input,
      });
      return request(
        "POST",
        projectPath(projectId, "/save"),
        SaveProjectResponseSchema,
        body,
        input.idempotencyKey,
      );
    },

    getRecovery() {
      return request("GET", "/api/recovery", RecoveryStateResponseSchema);
    },

    decideRecovery(projectId, input) {
      const body = validateRequest(RecoveryDecisionRequestV1Schema, {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        ...input,
      });
      return request(
        "POST",
        `/api/recovery/${encodeURIComponent(projectId)}/decision`,
        RecoveryDecisionResponseSchema,
        body,
        input.idempotencyKey,
      );
    },

    eventsEndpoint(projectId) {
      const url = new URL(projectPath(projectId, "/events"), baseUrl);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      return {
        url: url.toString(),
        protocols: [EVENTS_PROTOCOL, `${SESSION_PROTOCOL_PREFIX}${options.sessionToken}`],
      };
    },
  };
}
