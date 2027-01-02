import type {
  BrandKitV1,
  PrivacyScanRequestV1,
  PrivacyScanResponseV1,
  CleanAudioRequestV1,
  FileListingResponseV1,
  CommandEnvelopeV1,
  ImportAssetsResponseV1,
  MediaUrlResponseV1,
  AiDisclosureResponseV1,
  AiProviderInfoV1,
  EditPlanDecisionResponseV1,
  EditPlanV1,
  TranscriptionConsentResponseV1,
  TranscriptionProviderInfoV1,
  TranscriptionV1,
  ProjectSnapshotV1,
  McpProjectServerV1,
  McpServerV1,
  ToolCallRecordV1,
  ExportOptionsResponseV1,
  RenderFileUrlResponseV1,
  RenderJobV1,
  MediaJobV1,
  SourceAssetV1,
  LoudnessV1,
} from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import {
  buildReframeCommand,
  planReframe,
  reduceEditCommand,
  sourceAspect,
  type SubjectSample,
} from "@opencut/timeline-core";

import { SERVICE_ERROR_CODES, ServiceError } from "../api/errors.js";
import type { EventClientHandlers } from "../api/event-client.js";
import type {
  ProjectSummary,
  TrashedProjectSummary,
  WaveformPeaks,
  RecoveryDecisionResponse,
  RecoveryOffer,
  RecoveryStateResponse,
  SaveProjectResponse,
} from "../api/responses.js";
import type {
  CreateProjectInput,
  HistoryInput,
  AiDecisionInput,
  AiDisclosureInput,
  CreateAiPlanInput,
  CreateMcpServerInput,
  ReframeClipInput,
  CreateRenderInput,
  McpConsentInput,
  ToolCallDecisionInput,
  ImportAssetsInput,
  StartTranscriptionInput,
  TranscriptionConsentInput,
  RecoveryDecisionInput,
  ServiceClient,
} from "../api/service-client.js";
import type { ConnectEvents } from "../store/editor-store.js";

export function buildSnapshot(name = "Lesson One", seed = "editor-web"): ProjectSnapshotV1 {
  const builder = new ProjectBuilder(seed).named(name);
  const asset = builder.withAsset();
  const track = builder.withTrack("video");
  builder.withClip(track.id, asset.id, {
    id: "clip-a",
    timelineDurationUs: 2_000_000,
    sourceDurationUs: 2_000_000,
  });
  return builder.build();
}

export function firstClipRef(snapshot: ProjectSnapshotV1): { trackId: string; clipId: string } {
  const variant = snapshot.variants[snapshot.activeVariantId];
  const track = variant?.tracks[0];
  const clip = track?.clips[0];
  if (track === undefined || clip === undefined) throw new Error("Fixture has no clip");
  return { trackId: track.id, clipId: clip.id };
}

function withRevision(
  snapshot: ProjectSnapshotV1,
  revision: number,
  cursor: number,
  envelopes: CommandEnvelopeV1[],
) {
  return structuredClone({
    ...snapshot,
    revision,
    history: {
      cursor,
      entries: envelopes.map((envelope, index) => ({
        id: `history-${index}`,
        revision: index + 1,
        appliedAt: "2025-01-01T00:00:00.000Z",
        envelope,
      })),
    },
  });
}

function projectNotFound(): ServiceError {
  return new ServiceError(
    {
      code: "PROJECT_NOT_FOUND",
      message: "Project not found.",
      details: null,
      currentRevision: null,
    },
    404,
  );
}

/**
 * In-memory stand-in for the local service. Revisions, history cursors, and conflict
 * checks follow the service contract so store behavior is exercised end to end.
 */
export class FakeServiceClient implements ServiceClient {
  public readonly calls: { method: string; args: unknown[] }[] = [];
  public projects: ProjectSummary[] = [];
  /** Projects in the trash; trashProject() moves summaries here from `projects`. */
  public trash: TrashedProjectSummary[] = [];
  public snapshot: ProjectSnapshotV1;
  public failNext: Partial<Record<keyof ServiceClient, Error>> = {};
  /** Called after a command commits and before its response is returned. */
  public beforeApplyResponse: ((envelope: CommandEnvelopeV1, revision: number) => void) | null =
    null;
  /** When set, applyCommand() waits for this promise before answering. */
  public applyGate: Promise<void> | null = null;
  /** When set, save() waits for this promise before answering. */
  public saveGate: Promise<void> | null = null;
  /** Crash-recovery offers returned by getRecovery(); decisions remove them. */
  public recoveryOffers: RecoveryOffer[] = [];
  /**
   * When true, commands are applied with the real Timeline reducer, so the returned
   * snapshot shows the edit. Undo and redo still only move the history cursor.
   */
  public applyEdits = false;
  /** Result returned by importAssets(); accepted assets are added to the snapshot. */
  public importResult: ImportAssetsResponseV1 | null = null;
  private envelopes: CommandEnvelopeV1[] = [];

  public constructor(snapshot: ProjectSnapshotV1 = buildSnapshot()) {
    this.snapshot = structuredClone(snapshot);
  }

  private record(method: keyof ServiceClient, args: unknown[]): void {
    this.calls.push({ method, args });
    const failure = this.failNext[method];
    if (failure !== undefined) {
      delete this.failNext[method];
      throw failure;
    }
  }

  public callsTo(method: keyof ServiceClient) {
    return this.calls.filter((call) => call.method === method);
  }

  /** Simulates an edit made elsewhere (for example, by the AI pipeline). */
  public advanceExternally(): ProjectSnapshotV1 {
    this.snapshot = withRevision(
      this.snapshot,
      this.snapshot.revision + 1,
      this.snapshot.history.cursor,
      this.envelopes,
    );
    return structuredClone(this.snapshot);
  }

  public async listProjects(): Promise<ProjectSummary[]> {
    this.record("listProjects", []);
    return structuredClone(this.projects);
  }

  public async listTrash(): Promise<TrashedProjectSummary[]> {
    this.record("listTrash", []);
    return structuredClone(this.trash);
  }

  public async trashProject(projectId: string): Promise<void> {
    this.record("trashProject", [projectId]);
    const project = this.projects.find((item) => item.projectId === projectId);
    if (project === undefined) {
      if (this.trash.some((item) => item.projectId === projectId)) return;
      throw projectNotFound();
    }
    this.projects = this.projects.filter((item) => item !== project);
    this.trash = [
      { ...project, trashedAt: "2025-01-02T00:00:00.000Z", exportCount: 0, recordingCount: 0 },
      ...this.trash,
    ];
  }

  public async restoreProject(projectId: string): Promise<ProjectSummary> {
    this.record("restoreProject", [projectId]);
    const trashed = this.trash.find((item) => item.projectId === projectId);
    if (trashed === undefined) {
      throw projectNotFound();
    }
    const project: ProjectSummary = {
      projectId: trashed.projectId,
      name: trashed.name,
      revision: trashed.revision,
      updatedAt: trashed.updatedAt,
      assetCount: trashed.assetCount,
      durationUs: trashed.durationUs,
      coverAssetId: trashed.coverAssetId,
    };
    this.trash = this.trash.filter((item) => item !== trashed);
    this.projects = [project, ...this.projects];
    return structuredClone(project);
  }

  public async deleteProjectPermanently(projectId: string): Promise<void> {
    this.record("deleteProjectPermanently", [projectId]);
    if (!this.trash.some((item) => item.projectId === projectId)) {
      throw projectNotFound();
    }
    this.trash = this.trash.filter((item) => item.projectId !== projectId);
  }

  public async createProject(input: CreateProjectInput): Promise<ProjectSnapshotV1> {
    this.record("createProject", [input]);
    this.snapshot = { ...this.snapshot, name: input.name };
    return structuredClone(this.snapshot);
  }

  public async loadProject(projectId: string): Promise<ProjectSnapshotV1> {
    this.record("loadProject", [projectId]);
    return structuredClone(this.snapshot);
  }

  /** Result returned by uploadRecording(); its asset is added to the snapshot. */
  public recordingResult: ImportAssetsResponseV1 | null = null;

  /** Results by kind of recording, used before recordingResult. */
  public recordingResults: Partial<Record<"voice" | "screen" | "camera", ImportAssetsResponseV1>> =
    {};

  public async uploadRecording(
    projectId: string,
    recording: Blob,
    kind: "voice" | "screen" | "camera" = "voice",
  ): Promise<ImportAssetsResponseV1> {
    this.record("uploadRecording", [projectId, recording, kind]);
    const result = this.recordingResults[kind] ?? this.recordingResult;
    if (result === null) throw new Error("No recording result is set");
    const assets = { ...this.snapshot.assets };
    for (const { asset } of result.accepted) assets[asset.id] = asset;
    this.snapshot = { ...this.snapshot, revision: result.revision, assets };
    return structuredClone(result);
  }

  /** Result of measureLoudness(); null fails the call. */
  public loudness: LoudnessV1 | null = null;

  public async measureLoudness(
    projectId: string,
    assetId: string,
    sourceStartUs: number,
    sourceDurationUs: number,
  ): Promise<LoudnessV1> {
    this.record("measureLoudness", [projectId, assetId, sourceStartUs, sourceDurationUs]);
    if (this.loudness === null) throw new Error("No loudness is set");
    return { ...this.loudness };
  }

  /** File returned by cleanAudio(); added to the snapshot. Null fails the call. */
  public cleanedAsset: SourceAssetV1 | null = null;

  public async cleanAudio(
    projectId: string,
    input: Omit<CleanAudioRequestV1, "schemaVersion">,
  ): Promise<ImportAssetsResponseV1> {
    this.record("cleanAudio", [projectId, input]);
    const asset = this.cleanedAsset;
    if (asset === null) throw new Error("No cleaned asset is set");
    const revision = this.snapshot.revision + 1;
    this.snapshot = {
      ...this.snapshot,
      revision,
      assets: { ...this.snapshot.assets, [asset.id]: asset },
    };
    return structuredClone({
      revision,
      accepted: [{ index: 0, displayName: "cleaned.mkv", status: "created" as const, asset }],
      rejected: [],
    });
  }

  /** Pictures renderEquation() makes, in turn; an Error is thrown instead. */
  public equationAssets: (SourceAssetV1 | Error)[] = [];

  public async renderEquation(
    projectId: string,
    latex: string,
    color: string,
  ): Promise<ImportAssetsResponseV1> {
    this.record("renderEquation", [projectId, latex, color]);
    const next = this.equationAssets.shift();
    if (next === undefined) throw new Error("No equation picture is set");
    if (next instanceof Error) throw next;
    const revision = this.snapshot.revision + 1;
    this.snapshot = {
      ...this.snapshot,
      revision,
      assets: { ...this.snapshot.assets, [next.id]: next },
    };
    return structuredClone({
      revision,
      accepted: [
        { index: 0, displayName: "Equation.png", status: "created" as const, asset: next },
      ],
      rejected: [],
    });
  }

  /** Answer of scanPrivacy(); null fails the call. */
  public privacyScan: PrivacyScanResponseV1 | null = null;

  public async scanPrivacy(
    projectId: string,
    input: Omit<PrivacyScanRequestV1, "schemaVersion">,
  ): Promise<PrivacyScanResponseV1> {
    this.record("scanPrivacy", [projectId, input]);
    if (this.privacyScan === null) throw new Error("No privacy scan is set");
    return structuredClone(this.privacyScan);
  }

  /** The brand kit the service keeps. */
  public brandKit: BrandKitV1 | null = null;

  public async getBrandKit(): Promise<BrandKitV1 | null> {
    this.record("getBrandKit", []);
    return structuredClone(this.brandKit);
  }

  public async saveBrandKit(brandKit: BrandKitV1 | null): Promise<void> {
    this.record("saveBrandKit", [brandKit]);
    this.brandKit = structuredClone(brandKit);
  }

  /** Pictures returned by importSlides(); added to the snapshot. Null fails the call. */
  public slideAssets: SourceAssetV1[] | null = null;
  /** Thrown by importSlides() when set. */
  public importSlidesError: Error | null = null;

  public async importSlides(projectId: string, sourceUri: string): Promise<ImportAssetsResponseV1> {
    this.record("importSlides", [projectId, sourceUri]);
    if (this.importSlidesError !== null) throw this.importSlidesError;
    const slides = this.slideAssets;
    if (slides === null) throw new Error("No slides are set");
    const revision = this.snapshot.revision + 1;
    const assets = { ...this.snapshot.assets };
    for (const asset of slides) assets[asset.id] = asset;
    this.snapshot = { ...this.snapshot, revision, assets };
    return structuredClone({
      revision,
      accepted: slides.map((asset, index) => ({
        index,
        displayName: `Slide ${String(index + 1)}.png`,
        status: "created" as const,
        asset,
      })),
      rejected: [],
    });
  }

  /** Picture returned by captureFrame(); added to the snapshot. Null fails the call. */
  public frameAsset: SourceAssetV1 | null = null;

  public async captureFrame(
    projectId: string,
    assetId: string,
    sourceTimeUs: number,
  ): Promise<ImportAssetsResponseV1> {
    this.record("captureFrame", [projectId, assetId, sourceTimeUs]);
    const asset = this.frameAsset;
    if (asset === null) throw new Error("No frame asset is set");
    const revision = this.snapshot.revision + 1;
    this.snapshot = {
      ...this.snapshot,
      revision,
      assets: { ...this.snapshot.assets, [asset.id]: asset },
    };
    return structuredClone({
      revision,
      accepted: [{ index: 0, displayName: "Frame.png", status: "created" as const, asset }],
      rejected: [],
    });
  }

  public async importAssets(
    projectId: string,
    input: ImportAssetsInput,
  ): Promise<ImportAssetsResponseV1> {
    this.record("importAssets", [projectId, input]);
    const result = this.importResult ?? {
      revision: this.snapshot.revision,
      accepted: [],
      rejected: [],
    };
    if (result.accepted.length > 0) {
      const assets = { ...this.snapshot.assets };
      for (const { asset } of result.accepted) assets[asset.id] = asset;
      this.snapshot = { ...this.snapshot, revision: result.revision, assets };
    }
    return structuredClone(result);
  }

  public async getMediaUrl(projectId: string, assetId: string): Promise<MediaUrlResponseV1> {
    this.record("getMediaUrl", [projectId, assetId]);
    const asset = this.snapshot.assets[assetId];
    const source = asset?.proxy?.status === "ready" ? "proxy" : "source";
    return {
      url: `/api/media/${source}-${assetId}-${String(this.callsTo("getMediaUrl").length)}`,
      expiresAt: "2025-01-01T01:00:00.000Z",
      source,
      mimeType: "video/mp4",
    };
  }

  /** Assets whose thumbnail exists; others answer 404 like the service. */
  public thumbnails = new Set<string>();

  public async getThumbnailUrl(
    projectId: string,
    assetId: string,
  ): Promise<{ url: string; expiresAt: string }> {
    this.record("getThumbnailUrl", [projectId, assetId]);
    if (!this.thumbnails.has(assetId)) {
      throw new ServiceError(
        {
          code: "MEDIA_UNAVAILABLE",
          message: "The media file is missing or cannot be served.",
          details: null,
          currentRevision: null,
        },
        404,
      );
    }
    return { url: `/api/media/thumbnail-${assetId}`, expiresAt: "2025-01-01T01:00:00.000Z" };
  }

  /** Folder listings by path ("" for the import folders); others answer 404. */
  public folders = new Map<string, FileListingResponseV1>();

  public async listFiles(path: string | null): Promise<FileListingResponseV1> {
    this.record("listFiles", [path]);
    const listing = this.folders.get(path ?? "");
    if (listing === undefined) {
      throw new ServiceError(
        {
          code: "NOT_FOUND",
          message: "This folder cannot be opened.",
          details: null,
          currentRevision: null,
        },
        404,
      );
    }
    return structuredClone(listing);
  }

  /** Waveform peaks by asset; assets without an entry answer 404 like the service. */
  public waveforms = new Map<string, WaveformPeaks>();

  public async getWaveform(projectId: string, assetId: string): Promise<WaveformPeaks> {
    await this.getWaveformUrl(projectId, assetId);
    this.record("getWaveform", [projectId, assetId]);
    return structuredClone(this.waveforms.get(assetId) as WaveformPeaks);
  }

  public async getWaveformUrl(
    projectId: string,
    assetId: string,
  ): Promise<{ url: string; expiresAt: string }> {
    this.record("getWaveformUrl", [projectId, assetId]);
    if (!this.waveforms.has(assetId)) {
      throw new ServiceError(
        {
          code: "MEDIA_UNAVAILABLE",
          message: "The media file is missing or cannot be served.",
          details: null,
          currentRevision: null,
        },
        404,
      );
    }
    return { url: `/api/media/waveform-${assetId}`, expiresAt: "2025-01-01T01:00:00.000Z" };
  }

  public mcpServers: McpProjectServerV1[] = [];
  public toolCalls: ToolCallRecordV1[] = [];
  /** Tools a discovery returns, by server. */
  public mcpTools: Record<string, McpServerV1["tools"]> = {};

  public async listMcpServers(projectId: string): Promise<McpProjectServerV1[]> {
    this.record("listMcpServers", [projectId]);
    return structuredClone(this.mcpServers);
  }

  public async createMcpServer(input: CreateMcpServerInput): Promise<McpServerV1> {
    this.record("createMcpServer", [input]);
    const { transport } = input;
    const server: McpServerV1 = {
      schemaVersion: 1,
      id: `mcp-${input.idempotencyKey}`,
      name: input.name,
      transport:
        transport.type === "stdio"
          ? {
              ...transport,
              secretEnv: Object.fromEntries(
                Object.keys(transport.secretEnv).map((name) => [name, `secret:mcp-${name}`]),
              ),
            }
          : {
              ...transport,
              secretHeaders: Object.fromEntries(
                Object.keys(transport.secretHeaders).map((name) => [name, "secret:mcp-header"]),
              ),
            },
      destination:
        transport.type === "stdio" ? "This computer (server)" : new URL(transport.url).host,
      location: transport.type === "stdio" ? "local" : "remote",
      tools: [],
      toolsDiscoveredAt: null,
      lastError: null,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
    };
    this.mcpServers = [
      ...this.mcpServers,
      { server, consent: "not_granted", consentDecidedAt: null, connection: "disconnected" },
    ];
    return structuredClone(server);
  }

  public async removeMcpServer(serverId: string, idempotencyKey: string): Promise<void> {
    this.record("removeMcpServer", [serverId, idempotencyKey]);
    this.mcpServers = this.mcpServers.filter((item) => item.server.id !== serverId);
  }

  private mcpServer(serverId: string): McpProjectServerV1 {
    const server = this.mcpServers.find((item) => item.server.id === serverId);
    if (server === undefined) throw new Error("Unknown server");
    return server;
  }

  public async decideMcpConsent(
    projectId: string,
    serverId: string,
    input: McpConsentInput,
  ): Promise<McpProjectServerV1> {
    this.record("decideMcpConsent", [projectId, serverId, input]);
    const server = this.mcpServer(serverId);
    server.consent = input.decision === "grant" ? "granted" : "revoked";
    server.consentDecidedAt = "2025-01-01T00:00:01.000Z";
    if (input.decision === "revoke") {
      server.connection = "disconnected";
      this.toolCalls = this.toolCalls.map((call) =>
        call.serverId === serverId &&
        ["proposed", "awaiting_approval", "approved", "running"].includes(call.status)
          ? {
              ...call,
              status: "failed",
              failureCode: "MCP_CONSENT_REVOKED",
              failureMessage: "Access to this server was turned off for the project.",
              updatedAt: "2025-01-01T00:00:02.000Z",
            }
          : call,
      );
    }
    return structuredClone(server);
  }

  public async discoverMcpTools(
    projectId: string,
    serverId: string,
    idempotencyKey: string,
  ): Promise<McpProjectServerV1> {
    this.record("discoverMcpTools", [projectId, serverId, idempotencyKey]);
    const server = this.mcpServer(serverId);
    if (server.consent !== "granted") {
      throw new ServiceError(
        {
          code: "MCP_CONSENT_REQUIRED",
          message: "This project has not allowed this MCP server.",
          details: null,
          currentRevision: null,
        },
        403,
      );
    }
    server.server.tools = this.mcpTools[serverId] ?? [];
    server.server.toolsDiscoveredAt = "2025-01-01T00:00:01.000Z";
    server.connection = "connected";
    return structuredClone(server);
  }

  public async listToolCalls(projectId: string): Promise<ToolCallRecordV1[]> {
    this.record("listToolCalls", [projectId]);
    return structuredClone(this.toolCalls);
  }

  private updateCall(callId: string, changes: Partial<ToolCallRecordV1>): ToolCallRecordV1 {
    const call = this.toolCalls.find((item) => item.id === callId);
    if (call === undefined) throw new Error("Unknown call");
    const next = { ...call, ...changes, updatedAt: "2025-01-01T00:00:03.000Z" };
    this.toolCalls = this.toolCalls.map((item) => (item.id === callId ? next : item));
    return structuredClone(next);
  }

  public async decideToolCall(
    projectId: string,
    callId: string,
    input: ToolCallDecisionInput,
  ): Promise<ToolCallRecordV1> {
    this.record("decideToolCall", [projectId, callId, input]);
    return this.updateCall(callId, { status: input.decision });
  }

  public async cancelToolCall(
    projectId: string,
    callId: string,
    idempotencyKey: string,
  ): Promise<ToolCallRecordV1> {
    this.record("cancelToolCall", [projectId, callId, idempotencyKey]);
    return this.updateCall(callId, {
      status: "cancelled",
      failureCode: "MCP_TOOL_CALL_CANCELLED",
      failureMessage: "The call was cancelled.",
    });
  }

  public aiProviders: AiProviderInfoV1[] = [];
  public aiPlans: EditPlanV1[] = [];
  public firstAiTransfer = false;
  /** Items the next created plan holds; the plan is returned as `ready`. */
  public aiPlanItems: EditPlanV1["items"] = [];

  public async listAiProviders(): Promise<AiProviderInfoV1[]> {
    this.record("listAiProviders", []);
    return structuredClone(this.aiProviders);
  }

  public async createAiDisclosure(
    projectId: string,
    input: AiDisclosureInput,
  ): Promise<AiDisclosureResponseV1> {
    this.record("createAiDisclosure", [projectId, input]);
    const provider = this.aiProviders.find((item) => item.id === input.providerId);
    return {
      firstTransfer: this.firstAiTransfer,
      disclosure: {
        id: `disclosure-${input.idempotencyKey}`,
        projectId,
        providerId: input.providerId,
        destination: provider?.destination ?? "unknown",
        contentCategories: provider?.contentCategories ?? ["project_structure"],
        selectedRanges: input.selectedRanges,
        contextPreview: '{"timeline":{"durationUs":0}}',
        createdAt: "2025-01-01T00:00:00.000Z",
        usedByPlanId: null,
      },
    };
  }

  public async createAiPlan(projectId: string, input: CreateAiPlanInput): Promise<EditPlanV1> {
    this.record("createAiPlan", [projectId, input]);
    const plan: EditPlanV1 = {
      schemaVersion: 1,
      id: `plan-${input.idempotencyKey}`,
      projectId,
      request: input.request,
      status: "draft",
      baseRevision: this.snapshot.revision,
      items: [],
      omittedItems: [],
      suggestions: [],
      error: null,
      disclosureRecordId: input.disclosureRecordId,
      providerMetadata: { provider: "fake", model: null, requestId: null, details: {} },
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
    };
    this.aiPlans = [...this.aiPlans, plan];
    return structuredClone(plan);
  }

  public async listAiPlans(projectId: string): Promise<EditPlanV1[]> {
    this.record("listAiPlans", [projectId]);
    return structuredClone(this.aiPlans);
  }

  public async decideAiPlan(
    projectId: string,
    planId: string,
    input: AiDecisionInput,
  ): Promise<EditPlanDecisionResponseV1> {
    this.record("decideAiPlan", [projectId, planId, input]);
    this.checkRevision(input.expectedRevision);
    const plan = this.aiPlans.find((item) => item.id === planId);
    if (plan === undefined) throw new Error("Unknown plan");
    const results: EditPlanDecisionResponseV1["results"] = [];
    for (const { itemId, decision } of input.decisions) {
      const item = plan.items.find((candidate) => candidate.id === itemId);
      if (item === undefined) continue;
      if (decision === "rejected") {
        item.decision = "rejected";
        results.push({ itemId, outcome: "rejected", message: null });
        continue;
      }
      if (item.decision === "stale") {
        results.push({ itemId, outcome: "stale", message: "This can no longer be applied." });
        continue;
      }
      const envelope = {
        id: `ai-${itemId}`,
        idempotencyKey: `ai-${itemId}`,
        expectedRevision: this.snapshot.revision,
        actor: "ai" as const,
        command: item.command,
      };
      await this.applyCommand(projectId, envelope);
      item.decision = "applied";
      results.push({ itemId, outcome: "applied", message: null });
    }
    const pending = plan.items.some((item) => item.decision === "pending");
    const applied = plan.items.some((item) => item.decision === "applied");
    plan.status = pending
      ? applied
        ? "partially_applied"
        : "ready"
      : applied
        ? "applied"
        : "cancelled";
    return structuredClone({ plan, results, revision: this.snapshot.revision });
  }

  public transcriptionProviders: TranscriptionProviderInfoV1[] = [];
  public transcriptions: TranscriptionV1[] = [];
  /** Whether the next consent reports a first transfer to its provider. */
  public firstTransfer = false;

  public async listTranscriptionProviders(): Promise<TranscriptionProviderInfoV1[]> {
    this.record("listTranscriptionProviders", []);
    return structuredClone(this.transcriptionProviders);
  }

  public async createTranscriptionConsent(
    projectId: string,
    input: TranscriptionConsentInput,
  ): Promise<TranscriptionConsentResponseV1> {
    this.record("createTranscriptionConsent", [projectId, input]);
    const provider = this.transcriptionProviders.find((item) => item.id === input.providerId);
    const asset = this.snapshot.assets[input.assetId];
    return {
      firstTransfer: this.firstTransfer,
      consent: {
        id: `consent-${input.idempotencyKey}`,
        projectId,
        providerId: input.providerId,
        destination: provider?.destination ?? "unknown",
        contentCategories: ["audio"],
        assetId: input.assetId,
        ranges:
          input.ranges.length > 0
            ? input.ranges
            : [{ startUs: 0, endUs: asset?.probe.durationUs ?? 1 }],
        createdAt: "2025-01-01T00:00:00.000Z",
        usedByTranscriptionId: null,
      },
    };
  }

  public async startTranscription(
    projectId: string,
    input: StartTranscriptionInput,
  ): Promise<TranscriptionV1> {
    this.record("startTranscription", [projectId, input]);
    const transcription: TranscriptionV1 = {
      schemaVersion: 1,
      id: `transcription-${input.idempotencyKey}`,
      projectId,
      assetId: input.assetId,
      transcriptId: `transcript-${input.assetId}`,
      providerId: this.transcriptionProviders[0]?.id ?? "fake",
      consentRecordId: input.consentRecordId,
      language: input.language,
      status: "queued",
      ranges: input.ranges,
      completedRanges: [],
      failedRanges: [],
      errorCode: null,
      errorMessage: null,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
    };
    this.transcriptions = [...this.transcriptions, transcription];
    return structuredClone(transcription);
  }

  public async listTranscriptions(projectId: string): Promise<TranscriptionV1[]> {
    this.record("listTranscriptions", [projectId]);
    return structuredClone(this.transcriptions);
  }

  private checkRevision(expected: number): void {
    if (expected !== this.snapshot.revision) {
      throw new ServiceError(
        {
          code: SERVICE_ERROR_CODES.revisionConflict,
          message: "The project changed. Review the latest version and try again.",
          details: null,
          currentRevision: this.snapshot.revision,
        },
        409,
      );
    }
  }

  public mediaJobs: MediaJobV1[] = [];

  public async listMediaJobs(projectId: string): Promise<MediaJobV1[]> {
    this.record("listMediaJobs", [projectId]);
    return structuredClone(this.mediaJobs);
  }

  public async mediaJobAction(
    projectId: string,
    jobId: string,
    action: "retry" | "cancel",
  ): Promise<MediaJobV1> {
    this.record("mediaJobAction", [projectId, jobId, action]);
    const job = this.mediaJobs.find((item) => item.id === jobId);
    if (job === undefined) throw new Error("Unknown job");
    const next: MediaJobV1 = {
      ...job,
      status: action === "retry" ? "queued" : "cancelled",
      errorCode: action === "retry" ? null : job.errorCode,
      errorMessage: action === "retry" ? null : job.errorMessage,
      updatedAt: "2025-01-01T00:00:09.000Z",
    };
    this.mediaJobs = this.mediaJobs.map((item) => (item.id === jobId ? next : item));
    return structuredClone(next);
  }

  public renders: RenderJobV1[] = [];
  public exportOptions: ExportOptionsResponseV1 = {
    destinationFolder: "/Users/me/.opencut/projects/p/renders",
    presets: [
      {
        id: "youtube",
        name: "YouTube",
        aspectRatio: "16:9",
        width: 1920,
        height: 1080,
        fps: 30,
        format: "MP4",
        videoCodec: "H.264",
        audioCodec: "AAC",
        summary: "Horizontal 16:9, 1920 x 1080, 30 fps, MP4 (H.264 video, AAC audio)",
      },
      {
        id: "tiktok",
        name: "TikTok",
        aspectRatio: "9:16",
        width: 1080,
        height: 1920,
        fps: 30,
        format: "MP4",
        videoCodec: "H.264",
        audioCodec: "AAC",
        summary: "Vertical 9:16, 1080 x 1920, 30 fps, MP4 (H.264 video, AAC audio)",
      },
    ],
  };

  /** Font files by name, for getFontFile(); others fail as the service would (404). */
  public fontFiles = new Map<string, ArrayBuffer>();

  public async getFontFile(file: string): Promise<ArrayBuffer> {
    this.record("getFontFile", [file]);
    const bytes = this.fontFiles.get(file);
    if (bytes === undefined) throw new Error("The font could not be loaded.");
    return bytes.slice(0);
  }

  public async getExportOptions(projectId: string): Promise<ExportOptionsResponseV1> {
    this.record("getExportOptions", [projectId]);
    return structuredClone(this.exportOptions);
  }

  public async createRender(projectId: string, input: CreateRenderInput): Promise<RenderJobV1> {
    this.record("createRender", [projectId, input]);
    this.checkRevision(input.projectRevision);
    const job: RenderJobV1 = {
      schemaVersion: 1,
      kind: "render",
      id: `render-${input.idempotencyKey}`,
      projectId,
      projectRevision: input.projectRevision,
      variantId: input.variantId,
      preset: input.preset,
      status: "queued",
      progress: {
        percent: 0,
        phase: "queued",
        processedDurationUs: null,
        estimatedCompletionAt: null,
      },
      ...(input.stillAtUs === undefined || input.stillAtUs === null
        ? {
            fileName: `${input.fileName ?? `lesson-${input.preset}`}.mp4`.replace(
              /\.mp4\.mp4$/,
              ".mp4",
            ),
            durationUs:
              input.range === undefined
                ? (this.snapshot.variants[input.variantId]?.durationUs ?? 0)
                : input.range.endUs - input.range.startUs,
            ...(input.burnCaptions === false ? { burnCaptions: false } : {}),
            ...(input.range === undefined ? {} : { range: input.range }),
          }
        : {
            fileName: `${input.fileName ?? `lesson-${input.preset}-frame`}.png`.replace(
              /\.png\.png$/,
              ".png",
            ),
            durationUs: 1_000_000,
            stillAtUs: input.stillAtUs,
          }),
      outputUri: null,
      outputSizeBytes: null,
      errorCode: null,
      errorMessage: null,
      createdAt: "2025-01-01T00:00:00.000Z",
      updatedAt: "2025-01-01T00:00:00.000Z",
    };
    this.renders = [...this.renders, job];
    return structuredClone(job);
  }

  public async listRenders(projectId: string): Promise<RenderJobV1[]> {
    this.record("listRenders", [projectId]);
    return structuredClone(this.renders);
  }

  public async cancelRender(projectId: string, renderId: string): Promise<RenderJobV1> {
    this.record("cancelRender", [projectId, renderId]);
    const job = this.renders.find((item) => item.id === renderId);
    if (job === undefined) throw new Error("Unknown render");
    const next: RenderJobV1 = {
      ...job,
      status: "cancelled",
      progress: { ...job.progress, phase: "cancelled" },
      updatedAt: "2025-01-01T00:00:09.000Z",
    };
    this.renders = this.renders.map((item) => (item.id === renderId ? next : item));
    return structuredClone(next);
  }

  public async getRenderFileUrl(
    projectId: string,
    renderId: string,
    download: boolean,
  ): Promise<RenderFileUrlResponseV1> {
    this.record("getRenderFileUrl", [projectId, renderId, download]);
    const job = this.renders.find((item) => item.id === renderId);
    return {
      url: `/api/media/${renderId}${download ? "-download" : ""}`,
      expiresAt: "2025-01-01T01:00:00.000Z",
      fileName: job?.fileName ?? "x.mp4",
    };
  }

  /** Tracking samples the next reframe uses; none means the designated point only. */
  public trackingSamples: SubjectSample[] = [];

  public async reframeClip(projectId: string, input: ReframeClipInput): Promise<ProjectSnapshotV1> {
    this.record("reframeClip", [projectId, input]);
    const variant = this.snapshot.variants[input.variantId];
    const clip = variant?.tracks
      .flatMap((track) => track.clips)
      .find((item) => item.id === input.clipId);
    if (variant === undefined || clip === undefined) throw new Error("Unknown clip");
    const result = planReframe({
      variant,
      clip,
      sourceAspect: sourceAspect(this.snapshot, clip),
      designated: { point: input.subject, atSourceUs: input.designatedAtSourceUs },
      samples: this.trackingSamples,
      method: this.trackingSamples.length > 0 ? "tracked" : "static",
    });
    return this.applyCommand(projectId, {
      id: `reframe-${input.idempotencyKey}`,
      idempotencyKey: input.idempotencyKey,
      expectedRevision: input.expectedRevision,
      actor: "creator",
      command: buildReframeCommand(input.variantId, input.clipId, result),
    });
  }

  public async applyCommand(
    projectId: string,
    envelope: CommandEnvelopeV1,
  ): Promise<ProjectSnapshotV1> {
    this.record("applyCommand", [projectId, envelope]);
    if (this.applyGate !== null) await this.applyGate;
    this.checkRevision(envelope.expectedRevision);
    let edited = this.snapshot;
    if (this.applyEdits) {
      try {
        edited = reduceEditCommand(this.snapshot, envelope.command);
      } catch (error) {
        throw new ServiceError(
          {
            code: "INVALID_EDIT_COMMAND",
            message: error instanceof Error ? error.message : "Invalid edit command.",
            details: null,
            currentRevision: this.snapshot.revision,
          },
          422,
        );
      }
    }
    this.envelopes = [...this.envelopes.slice(0, this.snapshot.history.cursor), envelope];
    this.snapshot = withRevision(
      edited,
      this.snapshot.revision + 1,
      this.envelopes.length,
      this.envelopes,
    );
    this.beforeApplyResponse?.(envelope, this.snapshot.revision);
    return structuredClone(this.snapshot);
  }

  public async undo(projectId: string, input: HistoryInput): Promise<ProjectSnapshotV1> {
    this.record("undo", [projectId, input]);
    this.checkRevision(input.expectedRevision);
    this.snapshot = withRevision(
      this.snapshot,
      this.snapshot.revision + 1,
      this.snapshot.history.cursor - 1,
      this.envelopes,
    );
    return structuredClone(this.snapshot);
  }

  public async redo(projectId: string, input: HistoryInput): Promise<ProjectSnapshotV1> {
    this.record("redo", [projectId, input]);
    this.checkRevision(input.expectedRevision);
    this.snapshot = withRevision(
      this.snapshot,
      this.snapshot.revision + 1,
      this.snapshot.history.cursor + 1,
      this.envelopes,
    );
    return structuredClone(this.snapshot);
  }

  public async save(projectId: string, input: HistoryInput): Promise<SaveProjectResponse> {
    this.record("save", [projectId, input]);
    if (this.saveGate !== null) await this.saveGate;
    return { revision: input.expectedRevision, savedAt: "2025-01-01T00:00:05.000Z" };
  }

  public async getRecovery(): Promise<RecoveryStateResponse> {
    this.record("getRecovery", []);
    return structuredClone({
      status: "ready",
      previousSession: this.recoveryOffers.length > 0 ? "unclean" : "clean",
      offers: this.recoveryOffers,
    });
  }

  public async decideRecovery(
    projectId: string,
    input: RecoveryDecisionInput,
  ): Promise<RecoveryDecisionResponse> {
    this.record("decideRecovery", [projectId, input]);
    const offer = this.recoveryOffers.find((candidate) => candidate.projectId === projectId);
    if (offer === undefined) {
      throw new ServiceError(
        {
          code: "RECOVERY_OFFER_NOT_FOUND",
          message: "There is no recovery offer for this project.",
          details: null,
          currentRevision: null,
        },
        404,
      );
    }
    this.recoveryOffers = this.recoveryOffers.filter((candidate) => candidate !== offer);
    const accepted = input.decision === "accept";
    return {
      projectId,
      decision: accepted ? "accepted" : "dismissed",
      revision: offer.recoveredRevision,
      message: accepted
        ? `${offer.projectName} was recovered at revision ${String(offer.recoveredRevision)}.`
        : `Recovery for ${offer.projectName} was dismissed.`,
    };
  }

  public eventsEndpoint(projectId: string) {
    return {
      url: `ws://127.0.0.1:4310/api/projects/${projectId}/events`,
      protocols: ["opencut.events.v1"],
    };
  }
}

/** Captures the handlers the store registers so tests can push events into it. */
export function createEventRecorder() {
  const connections: { projectId: string; handlers: EventClientHandlers; stopped: boolean }[] = [];
  const connectEvents: ConnectEvents = (projectId, handlers) => {
    const entry = { projectId, handlers, stopped: false };
    connections.push(entry);
    return {
      stop: () => {
        entry.stopped = true;
      },
    };
  };
  return { connections, connectEvents };
}

export function sequentialIds(prefix = "id"): () => string {
  let next = 0;
  return () => `${prefix}-${String(next++).padStart(4, "0")}`;
}
