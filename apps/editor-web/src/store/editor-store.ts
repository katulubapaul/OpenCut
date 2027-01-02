import { MAX_PRIVACY_SCAN_US } from "@opencut/contracts";
import { fontCoverage, type CodePointRanges } from "@opencut/fonts";
import { removedTransitions } from "@opencut/timeline-core";
import { transitionKind } from "@opencut/transitions";
import type {
  BrandKitV1,
  CleanAudioRequestV1,
  CommandEnvelopeV1,
  FileListingResponseV1,
  EditCommandV1,
  ImportAssetsResponseV1,
  ProjectSnapshotV1,
  AiDisclosureResponseV1,
  AiProviderInfoV1,
  EditPlanV1,
  McpProjectServerV1,
  ExportOptionsResponseV1,
  MediaJobV1,
  RenderJobV1,
  TimeRange,
  ToolCallRecordV1,
  TranscriptionConsentResponseV1,
  TranscriptionProviderInfoV1,
  TranscriptionV1,
  StructuredError,
  ClipAnimationV1,
  VisualTransform,
  WebSocketEventV1,
  SourceAssetV1,
  LoudnessV1,
  ExportPresetId,
} from "@opencut/contracts";

import {
  CLIENT_ERROR_CODES,
  clientError,
  SERVICE_ERROR_CODES,
  toServiceError,
} from "../api/errors.js";
import type { ConnectionStatus, EventClientHandlers, ResyncReason } from "../api/event-client.js";
import type {
  ProjectSummary,
  RecoveryOffer,
  TrashedProjectSummary,
  WaveformPeaks,
} from "../api/responses.js";
import type { CreateMcpServerInput, ServiceClient } from "../api/service-client.js";
import {
  generateCaptionClips,
  captionClipsFromCues,
  CaptionFileError,
  parseCaptionFile,
  type CaptionFileCue,
  proposeTranscriptRemoval,
  reduceEditCommand,
  type TranscriptRemovalProposal,
} from "@opencut/timeline-core";
import { MediaUrlCache } from "../preview/media-url-cache.js";
import { buildAddEquation, buildAddSlidesCommands } from "../timeline/timeline-edits.js";
import type { BrandParts } from "../brand/brand-apply.js";
import type { PlacedFinding } from "../timeline/privacy-blurs.js";
import { clampZoomIndex, DEFAULT_ZOOM_INDEX } from "../timeline/timeline-geometry.js";
import type { TransitionPlaceRef } from "../transitions/transition-places.js";

export type LoadStatus = "idle" | "loading" | "ready" | "error";
export type SaveStatus = "idle" | "saving" | "saved" | "failed";
export type AutosaveStatus = "idle" | "pending" | "saving" | "saved" | "failed";
export type PreviewPlaybackStatus = "paused" | "playing" | "ended";
export type PreviewQualityLevel = "full" | "half" | "quarter";

/** A proposed removal of transcript words, shown on the Timeline until decided. */
export interface TranscriptProposal {
  readonly transcriptId: string;
  readonly assetId: string;
  readonly sourceRange: TimeRange;
  /** The words, for display. */
  readonly text: string;
  readonly wordIds: readonly string[];
  /** Timeline intervals at the revision it was made; recomputed on approval. */
  readonly ranges: readonly TimeRange[];
  readonly removedDurationUs: number;
}

export interface TranscriptionState {
  readonly providers: {
    readonly status: LoadStatus;
    readonly items: readonly TranscriptionProviderInfoV1[];
  };
  /** Transcription operations of the open Project, oldest first. */
  readonly operations: readonly TranscriptionV1[];
  readonly proposal: TranscriptProposal | null;
}

export interface AiState {
  readonly providers: {
    readonly status: LoadStatus;
    readonly items: readonly AiProviderInfoV1[];
  };
  /** Edit Plans of the open Project, oldest first. */
  readonly plans: readonly EditPlanV1[];
}

export interface McpState {
  /** Configured MCP Servers as seen by the open Project. */
  readonly servers: {
    readonly status: LoadStatus;
    readonly items: readonly McpProjectServerV1[];
  };
  /** Tool Calls of the open Project, oldest first. */
  readonly toolCalls: readonly ToolCallRecordV1[];
  /** Outcome of the latest MCP action, for assistive technology. */
  readonly announcement: string | null;
}

export interface RenderState {
  readonly options: {
    readonly status: LoadStatus;
    readonly value: ExportOptionsResponseV1 | null;
  };
  /** Render Jobs of the open Project, oldest first. */
  readonly jobs: readonly RenderJobV1[];
}

export interface PreviewState {
  /** Requested and reported playback state. Commands set it; the Preview reports `ended`. */
  readonly status: PreviewPlaybackStatus;
  /** Preview resolution only. Render Job settings are separate. */
  readonly quality: PreviewQualityLevel;
  readonly presentedFrames: number;
  readonly droppedFrames: number;
  /** A lower quality the Preview suggests after sustained dropped frames. */
  readonly suggestedQuality: PreviewQualityLevel | null;
}

export type PendingOperationKind =
  | "list_projects"
  | "trash"
  | "create_project"
  | "open_project"
  | "command"
  | "undo"
  | "redo"
  | "save"
  | "resync"
  | "recovery"
  | "import_assets"
  | "transcription"
  | "ai_plan"
  | "ai_decision"
  | "mcp"
  | "reframe"
  | "render";

export interface PendingOperation {
  readonly id: string;
  readonly kind: PendingOperationKind;
  readonly label: string;
  readonly startedAt: string;
}

export interface ClipRef {
  readonly trackId: string;
  readonly clipId: string;
}

export interface OverlayDraft {
  readonly trackId: string;
  readonly clipId: string;
  /** The Clip's own transform and opacity after the change. */
  readonly transform: VisualTransform;
  readonly opacity: number;
  /** Its animation after the change, when keyframed properties changed. */
  readonly animation?: ClipAnimationV1 | undefined;
  /** Where the overlay is at the playhead (with its Keyframes), for the handles. */
  readonly shown: VisualTransform;
}

/** The snapshot with an overlay draft applied, for the Preview. */
export function withOverlayDraft(
  snapshot: ProjectSnapshotV1,
  draft: OverlayDraft | null,
): ProjectSnapshotV1 {
  if (draft === null) return snapshot;
  const variant = activeVariant(snapshot);
  if (variant === undefined) return snapshot;
  return {
    ...snapshot,
    variants: {
      ...snapshot.variants,
      [variant.id]: {
        ...variant,
        tracks: variant.tracks.map((track) =>
          track.id !== draft.trackId
            ? track
            : {
                ...track,
                clips: track.clips.map((clip) =>
                  clip.id === draft.clipId
                    ? {
                        ...clip,
                        transform: draft.transform,
                        opacity: draft.opacity,
                        ...(draft.animation === undefined ? {} : { animation: draft.animation }),
                      }
                    : clip,
                ),
              },
        ),
      },
    },
  };
}

export interface EditorState {
  readonly projects: {
    readonly status: LoadStatus;
    readonly items: readonly ProjectSummary[];
    readonly error: StructuredError | null;
  };
  /** Projects moved to the trash, which can be restored or deleted for good. */
  readonly trash: {
    readonly status: LoadStatus;
    readonly items: readonly TrashedProjectSummary[];
    readonly error: StructuredError | null;
    /** Outcome of the latest move to or from the trash, announced to assistive technology. */
    readonly announcement: string | null;
  };
  readonly project: {
    readonly status: LoadStatus;
    /** Project being opened or created, so loading UI can name it. */
    readonly requestedProjectId: string | null;
    readonly snapshot: ProjectSnapshotV1 | null;
    readonly error: StructuredError | null;
  };
  readonly selection: { readonly clips: readonly ClipRef[] };
  /** The Cut or Clip edge the Transitions tab edits, chosen on the Timeline. */
  readonly transitionTarget: TransitionPlaceRef | null;
  /**
   * Where an overlay is being dragged to on the Preview, shown there before the edit is
   * made when the drag ends (Requirement 6.3).
   */
  readonly overlayDraft: OverlayDraft | null;
  /**
   * An overlay's animation playing in the Preview from its Clip's start to its end,
   * without moving the playhead (Requirement 7.7).
   */
  readonly animationPreview: {
    readonly trackId: string;
    readonly clipId: string;
    readonly startUs: number;
    readonly endUs: number;
  } | null;
  /**
   * Edits shown optimistically but not yet confirmed by the service. `project.snapshot`
   * is the last confirmed snapshot with these edits applied on top.
   */
  readonly pendingEdits: number;
  /** Outcome of the latest undo, redo, or rolled-back edit, for assistive technology. */
  readonly editAnnouncement: string | null;
  /** The Clip whose backdrop colour is being picked from the Preview, if any. */
  readonly keyColorPick: ClipRef | null;
  readonly playheadUs: number;
  /** Timeline zoom (an index into ZOOM_LEVELS_PX_PER_SECOND) and snapping. */
  readonly timelineView: { readonly zoomIndex: number; readonly snapping: boolean };
  readonly preview: PreviewState;
  readonly transcription: TranscriptionState;
  readonly ai: AiState;
  readonly mcp: McpState;
  readonly renders: RenderState;
  /** Derived-media jobs (preview copies, thumbnails, waveforms) of the open Project. */
  readonly mediaJobs: readonly MediaJobV1[];
  /** Media bin import state. */
  readonly media: {
    readonly importing: boolean;
    /** Result of the latest import, so rejected files and reasons stay visible. */
    readonly lastImport: ImportAssetsResponseV1 | null;
  };
  readonly pendingOperations: readonly PendingOperation[];
  readonly save: {
    readonly status: SaveStatus;
    readonly lastSavedRevision: number | null;
    readonly lastSavedAt: string | null;
    readonly error: StructuredError | null;
  };
  readonly autosave: {
    readonly status: AutosaveStatus;
    /** Snapshot that holds the latest autosaved state, when known. */
    readonly snapshotId: string | null;
    /** Stable service code of the latest autosave failure. */
    readonly failureCode: string | null;
  };
  /** Crash-recovery offers from the local service. */
  readonly recovery: {
    readonly status: LoadStatus;
    readonly offers: readonly RecoveryOffer[];
    readonly error: StructuredError | null;
    /** Project whose accept or dismiss request is in flight. */
    readonly decidingProjectId: string | null;
    /** Outcome of the latest decision, announced to assistive technology. */
    readonly announcement: string | null;
  };
  readonly connection: ConnectionStatus;
  /** Incremented whenever the composition may have changed, so Preview can refresh. */
  readonly previewEpoch: number;
  /** Latest failure of a user-initiated operation, shown in the global alert region. */
  readonly lastError: StructuredError | null;
}

export interface EventConnection {
  stop(): void;
}

export type ConnectEvents = (projectId: string, handlers: EventClientHandlers) => EventConnection;

export interface EditorStoreOptions {
  client: ServiceClient;
  connectEvents?: ConnectEvents;
  createId?: () => string;
  now?: () => Date;
  defaultAutosaveInactivityMs?: number;
}

export interface EditorStore {
  getState(): EditorState;
  subscribe(listener: () => void): () => void;
  loadProjects(): Promise<void>;
  createProject(name: string): Promise<void>;
  openProject(projectId: string): Promise<void>;
  closeProject(): void;
  loadTrash(): Promise<void>;
  /** Moves a Project to the trash. Resolves with the failure, or null on success. */
  trashProject(projectId: string): Promise<StructuredError | null>;
  restoreProject(projectId: string): Promise<StructuredError | null>;
  /** Deletes a trashed Project for good. Imported media files are kept. */
  deleteProjectPermanently(projectId: string): Promise<StructuredError | null>;
  dispatchCommand(command: EditCommandV1): Promise<boolean>;
  /** Imports local files by absolute path or file: URI, then reloads the Project. */
  importAssets(sourceUris: readonly string[]): Promise<ImportAssetsResponseV1 | null>;
  /**
   * Saves a voice-over recording in the Project and imports it, then reloads the Project.
   * Resolves with the new asset, or the failure for the recorder to show.
   */
  /** Measures how loud a Clip's sound is, for levelling. */
  measureClipLoudness(
    ref: ClipRef,
  ): Promise<{ ok: true; loudness: LoudnessV1 } | { ok: false; error: StructuredError | null }>;
  /**
   * Holds the frame at `atUs` of a video Clip for `durationUs`: saves the frame as a
   * picture, then splits the Clip there and puts the picture in between, as one edit.
   */
  /**
   * Makes a copy of the clip's file with cleaner sound, then plays the copy in place of
   * the file in every clip of the active version that uses it (one undoable edit).
   */
  cleanClipAudio(
    ref: ClipRef,
    options: Omit<CleanAudioRequestV1, "schemaVersion" | "assetId">,
  ): Promise<{ ok: true; clips: number } | { ok: false; error: StructuredError | null }>;
  insertFreezeFrame(
    ref: ClipRef,
    atUs: number,
    durationUs: number,
  ): Promise<{ ok: true } | { ok: false; error: StructuredError | null }>;
  /**
   * Draws each page of a PDF (by path or file: URI) as a picture, imports them, and
   * places them one after another at the playhead, `durationUs` each, on a free video
   * Track (a new one when none is free). The new Clips are selected.
   */
  importSlides(
    sourceUri: string,
    durationUs: number,
  ): Promise<{ ok: true; slides: number } | { ok: false; error: StructuredError | null }>;
  saveRecording(
    recording: Blob,
    kind?: "voice" | "screen" | "camera",
  ): Promise<{ ok: true; asset: SourceAssetV1 } | { ok: false; error: StructuredError | null }>;
  /** A same-origin URL media elements can load for an asset, or null when unavailable. */
  mediaUrl(assetId: string): Promise<string | null>;
  /** A new unique ID, for Clips created by Timeline edits. */
  newId(): string;
  setZoom(zoomIndex: number): void;
  setPreviewStatus(status: PreviewPlaybackStatus): void;
  loadAiProviders(): Promise<void>;
  /** Records what an AI request would send. Nothing is sent. Null on failure. */
  prepareAiPlan(
    providerId: string,
    ranges: readonly TimeRange[],
  ): Promise<AiDisclosureResponseV1 | null>;
  /** Sends the reviewed context and asks for a plan. Call only after the Creator confirmed. */
  startAiPlan(
    disclosure: AiDisclosureResponseV1["disclosure"],
    request: string,
  ): Promise<EditPlanV1 | null>;
  /** Approves or rejects one plan item. Approval applies it as its own undoable edit. */
  decideAiItem(planId: string, itemId: string, decision: "approved" | "rejected"): Promise<boolean>;
  /**
   * Designates the subject of a visual Clip in the active version at a source time; the
   * service follows it and applies the crop and flagged ranges as one undoable edit.
   */
  reframeClip(
    clipId: string,
    subject: { x: number; y: number },
    atSourceUs: number,
  ): Promise<boolean>;
  /** Retries or cancels a derived-media job. */
  mediaJobAction(jobId: string, action: "retry" | "cancel"): Promise<boolean>;
  loadExportOptions(): Promise<void>;
  /**
   * Queues an export of the current revision, or with `stillAtUs` a PNG picture of the
   * frame shown at that time. Rendering never changes the Project.
   */
  startRender(input: {
    variantId: string;
    preset: ExportPresetId;
    fileName: string | null;
    stillAtUs?: number | null;
    /** False leaves captions out of the picture. Default true. */
    burnCaptions?: boolean;
    /** Only this part of the version, as a video of its own (a chapter as a short). */
    range?: TimeRange;
    /** Start it without its own announcement (several exports at once announce once). */
    quiet?: boolean;
  }): Promise<RenderJobV1 | null>;
  cancelRender(renderId: string): Promise<boolean>;
  /** A link to a finished export, to play it or (with `download`) save it. Null on failure. */
  renderFileUrl(renderId: string, download: boolean): Promise<string | null>;
  /**
   * The characters a Bundled Font file can draw, read from the file itself, or null when
   * it cannot be loaded. Loaded once per file.
   */
  fontCoverage(file: string): Promise<CodePointRanges | null>;
  /**
   * A link to an asset's generated thumbnail, or null when there is none yet. Failures
   * are not reported: the media bin shows a placeholder instead.
   */
  thumbnailUrl(assetId: string): Promise<string | null>;
  /**
   * Lists the import folders (null) or one folder inside them for the file picker. A
   * failure is returned, not reported globally, so the picker can show it in place.
   */
  listFiles(
    path: string | null,
  ): Promise<{ ok: true; listing: FileListingResponseV1 } | { ok: false; message: string }>;
  /** Like `thumbnailUrl`, for an asset of any Project (used by the project browser). */
  projectThumbnailUrl(projectId: string, assetId: string): Promise<string | null>;
  /**
   * The asset's waveform peaks, or null when there are none yet. `version` names the
   * waveform job result (its update time), so a newer waveform replaces a cached one.
   */
  waveform(assetId: string, version: string): Promise<WaveformPeaks | null>;
  loadMcpServers(): Promise<void>;
  /** Adds an MCP Server for this computer. It stays off in every Project until allowed. */
  addMcpServer(input: Omit<CreateMcpServerInput, "idempotencyKey">): Promise<boolean>;
  /** Forgets a server and deletes its Credentials. Open calls to it fail. */
  removeMcpServer(serverId: string): Promise<boolean>;
  /** Allows (after the Creator saw the destination) or turns off a server for this Project. */
  setMcpConsent(serverId: string, decision: "grant" | "revoke"): Promise<boolean>;
  /** Connects to an allowed server and lists its tools. */
  discoverMcpTools(serverId: string): Promise<boolean>;
  /** The Approval Gate: sends exactly the shown inputs on approval; nothing on denial. */
  decideToolCall(callId: string, decision: "approved" | "denied"): Promise<boolean>;
  cancelToolCall(callId: string): Promise<boolean>;
  loadTranscriptionProviders(): Promise<void>;
  /**
   * Records what transcription would send. Nothing is sent. Returns null on failure, with
   * the error in `lastError`.
   */
  prepareTranscription(
    assetId: string,
    providerId: string,
    ranges?: readonly TimeRange[],
  ): Promise<TranscriptionConsentResponseV1 | null>;
  /** Sends the consented audio. Call only after the Creator confirmed. */
  startTranscription(
    consent: TranscriptionConsentResponseV1["consent"],
    language: string,
  ): Promise<TranscriptionV1 | null>;
  /** Proposes removing these words of a Transcript from the Timeline. Changes nothing. */
  proposeTranscriptRemoval(transcriptId: string, wordIds: readonly string[]): boolean;
  dismissTranscriptProposal(): void;
  /**
   * Creates Caption Clips from a Transcript on a caption Track (`"new"` adds one),
   * replacing that Track's captions, as one undoable edit. Returns the Track ID.
   */
  generateCaptions(transcriptId: string, trackId: string | "new"): Promise<string | null>;
  /**
   * Puts the captions of an SRT or WebVTT file on a caption Track (replacing what is
   * there) as one undoable edit. Resolves to the Track's id, or null with the reason
   * announced.
   */
  importCaptionFile(contents: string, trackId: string | "new"): Promise<string | null>;
  /** Applies the proposal to the current Timeline through the command pipeline. */
  approveTranscriptProposal(): Promise<boolean>;
  setPreviewQuality(quality: PreviewQualityLevel): void;
  reportPreviewStats(stats: {
    readonly presentedFrames: number;
    readonly droppedFrames: number;
    readonly suggestedQuality: PreviewQualityLevel | null;
  }): void;
  setSnapping(enabled: boolean): void;
  undo(): Promise<boolean>;
  redo(): Promise<boolean>;
  save(): Promise<boolean>;
  resync(reason?: ResyncReason): Promise<void>;
  setSelection(clips: readonly ClipRef[]): void;
  /**
   * Makes a picture of a LaTeX equation and puts it at the playhead (or, with `ref`, in
   * place of that equation Clip's picture). Resolves with the Clip, or the mistake.
   */
  saveEquation(
    latex: string,
    color: string,
    ref?: ClipRef,
  ): Promise<{ ok: true; ref: ClipRef } | { ok: false; error: StructuredError | null }>;
  /**
   * Reads the text of a video clip (on this computer) and finds what looks private: where
   * and when it shows in the clip. Nothing changes until the findings are blurred.
   */
  scanClipPrivacy(
    ref: ClipRef,
  ): Promise<
    | { ok: true; placed: PlacedFinding[]; framesRead: number }
    | { ok: false; error: StructuredError | null }
  >;
  /** The brand kit kept for this computer. */
  loadBrandKit(): Promise<
    { ok: true; brandKit: BrandKitV1 | null } | { ok: false; message: string }
  >;
  saveBrandKit(brandKit: BrandKitV1 | null): Promise<{ ok: true } | { ok: false; message: string }>;
  /**
   * Applies a brand kit to the active version: imports its files, then adds the intro,
   * outro and logo and restyles the text (see brand-apply.ts). Resolves with what was
   * done and what could not be.
   */
  applyBrandKit(
    brandKit: BrandKitV1,
    parts: BrandParts,
  ): Promise<{ done: string[]; problems: string[] }>;
  /** Starts (a Clip) or stops (null) picking a green screen colour from the Preview. */
  setKeyColorPick(ref: ClipRef | null): void;
  /** Plays a Clip's animation in the Preview without moving the playhead. */
  previewAnimation(ref: ClipRef): void;
  stopAnimationPreview(): void;
  /** Shows an overlay at a new place in the Preview without editing it (null: none). */
  setOverlayDraft(draft: OverlayDraft | null): void;
  /** Chooses the Cut or Clip edge the Transitions tab edits (null: follow the selection). */
  setTransitionTarget(target: TransitionPlaceRef | null): void;
  setPlayhead(timeUs: number): void;
  dismissError(): void;
  loadRecovery(): Promise<void>;
  /** Accepts or dismisses one recovery offer. Resolves true when the service confirmed. */
  decideRecovery(projectId: string, decision: "accept" | "dismiss"): Promise<boolean>;
  dispose(): void;
}

export const DEFAULT_AUTOSAVE_INACTIVITY_MS = 2_000;

export const DEFAULT_CAPTION_STYLE = {
  fontFamily: "sans-serif",
  fontSizePx: 48,
  color: "#ffffff",
  backgroundColor: "#000000",
  align: "center",
} as const;

export const INITIAL_EDITOR_STATE: EditorState = {
  projects: { status: "idle", items: [], error: null },
  trash: { status: "idle", items: [], error: null, announcement: null },
  project: { status: "idle", requestedProjectId: null, snapshot: null, error: null },
  selection: { clips: [] },
  pendingEdits: 0,
  editAnnouncement: null,
  keyColorPick: null,
  transitionTarget: null,
  overlayDraft: null,
  animationPreview: null,
  playheadUs: 0,
  timelineView: { zoomIndex: DEFAULT_ZOOM_INDEX, snapping: true },
  media: { importing: false, lastImport: null },
  transcription: {
    providers: { status: "idle", items: [] },
    operations: [],
    proposal: null,
  },
  ai: { providers: { status: "idle", items: [] }, plans: [] },
  mcp: { servers: { status: "idle", items: [] }, toolCalls: [], announcement: null },
  renders: { options: { status: "idle", value: null }, jobs: [] },
  mediaJobs: [],
  preview: {
    status: "paused",
    quality: "full",
    presentedFrames: 0,
    droppedFrames: 0,
    suggestedQuality: null,
  },
  pendingOperations: [],
  save: { status: "idle", lastSavedRevision: null, lastSavedAt: null, error: null },
  autosave: { status: "idle", snapshotId: null, failureCode: null },
  recovery: {
    status: "idle",
    offers: [],
    error: null,
    decidingProjectId: null,
    announcement: null,
  },
  connection: "idle",
  previewEpoch: 0,
  lastError: null,
};

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

export function activeVariant(snapshot: ProjectSnapshotV1 | null) {
  return snapshot === null ? undefined : snapshot.variants[snapshot.activeVariantId];
}

export function canUndo(state: EditorState): boolean {
  const snapshot = state.project.snapshot;
  return snapshot !== null && (snapshot.history.cursor > 0 || state.pendingEdits > 0);
}

/** A pending edit will discard the redo branch, so redo waits until none are pending. */
export function canRedo(state: EditorState): boolean {
  const snapshot = state.project.snapshot;
  return (
    snapshot !== null &&
    state.pendingEdits === 0 &&
    snapshot.history.cursor < snapshot.history.entries.length
  );
}

export function isSaving(state: EditorState): boolean {
  return state.save.status === "saving";
}

export function hasUnsavedChanges(state: EditorState): boolean {
  const snapshot = state.project.snapshot;
  return (
    snapshot !== null &&
    (state.pendingEdits > 0 || snapshot.revision !== state.save.lastSavedRevision)
  );
}

const COMMAND_LABELS: Readonly<Record<EditCommandV1["type"], string>> = {
  add_clip: "add clip",
  trim_clip: "trim clip",
  split_clip: "split clip",
  move_clip: "move clip",
  duplicate_clip: "duplicate clip",
  delete_clip: "delete clip",
  remove_timeline_range: "remove range",
  speed_up_timeline_ranges: "speed-up of pauses",
  insert_timeline_gap: "room for an intro",
  update_caption: "caption edit",
  set_caption_clips: "caption change",
  add_track: "new track",
  set_aspect_ratio: "aspect ratio change",
  apply_layout_template: "layout change",
  create_variant: "new variant",
  select_variant: "version switch",
  set_reframe: "reframe",
  set_transition: "transition",
  remove_transition: "transition removal",
  apply_transition_to_track: "transitions on a track",
  set_clip_transform: "overlay placement",
  update_text: "text edit",
  set_clip_animation: "animation change",
  apply_title_preset: "title style",
  style_text_overlays: "text style",
  set_clip_audio: "audio change",
  set_clip_speed: "speed change",
  insert_freeze_frame: "freeze frame",
  set_marker: "marker",
  remove_marker: "marker removal",
  set_ducking: "ducking change",
  set_clip_color: "colour change",
  set_clip_chroma_key: "green screen change",
  set_clip_equation: "equation edit",
  update_blur: "blur change",
  update_zoom: "zoom change",
  update_annotation: "annotation change",
  replace_clip_asset: "sound clean-up",
};

/**
 * Announces Transitions an edit removed because their Clips no longer meet
 * (Requirement 2.7). Edits of Transitions themselves are not announced this way.
 */
function removedTransitionsAnnouncement(
  command: EditCommandV1,
  before: ProjectSnapshotV1,
  after: ProjectSnapshotV1,
): string | undefined {
  if (
    command.type === "set_transition" ||
    command.type === "remove_transition" ||
    command.type === "apply_transition_to_track"
  ) {
    return undefined;
  }
  const from = activeVariant(before);
  const to = after.variants[from?.id ?? ""];
  if (from === undefined || to === undefined) return undefined;
  const removed = removedTransitions(from, to);
  if (removed.length === 0) return undefined;
  const names = removed.map((item) => transitionKind(item.kind)?.name ?? item.kind);
  return removed.length === 1
    ? `The ${names[0] ?? ""} transition was removed because its clips no longer meet.`
    : `${String(removed.length)} transitions were removed because their clips no longer meet: ${names.join(", ")}.`;
}

export function commandLabel(type: EditCommandV1["type"]): string {
  return COMMAND_LABELS[type];
}

function pruneSelection(
  clips: readonly ClipRef[],
  snapshot: ProjectSnapshotV1,
): readonly ClipRef[] {
  const variant = activeVariant(snapshot);
  if (variant === undefined) return [];
  const present = new Set(
    variant.tracks.flatMap((track) => track.clips.map((clip) => `${track.id}\u0000${clip.id}`)),
  );
  const kept = clips.filter((ref) => present.has(`${ref.trackId}\u0000${ref.clipId}`));
  return kept.length === clips.length ? clips : kept;
}

export function createEditorStore(options: EditorStoreOptions): EditorStore {
  const { client } = options;
  const createId = options.createId ?? (() => globalThis.crypto.randomUUID());
  const now = options.now ?? (() => new Date());
  const autosaveInactivityMs =
    options.defaultAutosaveInactivityMs ?? DEFAULT_AUTOSAVE_INACTIVITY_MS;

  let state: EditorState = INITIAL_EDITOR_STATE;
  const mediaUrls = new MediaUrlCache(client, () => now().getTime());
  const fontCoverages = new Map<string, Promise<CodePointRanges | null>>();
  const listeners = new Set<() => void>();
  let connection: EventConnection | null = null;
  /** Serializes mutations so each one is sent against the latest known revision. */
  let mutationQueue: Promise<unknown> = Promise.resolve();
  /** Command IDs this client sent; their revision events do not require a refetch. */
  const ownCommandIds = new Set<string>();
  /** Increments on open/close so late responses for a previous project are discarded. */
  let sessionGeneration = 0;
  // Waveform peaks by project, asset, and waveform version. Small: one entry per audio asset.
  const waveforms = new Map<string, Promise<WaveformPeaks | null>>();

  function setState(update: (current: EditorState) => EditorState): void {
    const next = update(state);
    if (next === state) return;
    state = next;
    for (const listener of listeners) listener();
  }

  function beginOperation(kind: PendingOperationKind, label: string): string {
    const id = createId();
    const operation: PendingOperation = { id, kind, label, startedAt: now().toISOString() };
    setState((current) => ({
      ...current,
      pendingOperations: [...current.pendingOperations, operation],
    }));
    return id;
  }

  function endOperation(id: string): void {
    setState((current) => ({
      ...current,
      pendingOperations: current.pendingOperations.filter((operation) => operation.id !== id),
    }));
  }

  /** The latest snapshot confirmed by the service, without optimistic edits. */
  let confirmed: ProjectSnapshotV1 | null = null;
  /** Optimistic edits in the order they will be sent. */
  let pending: { readonly id: string; readonly command: EditCommandV1 }[] = [];

  /** Confirmed state plus pending edits. Edits the reducer rejects are left out. */
  function displayedSnapshot(base: ProjectSnapshotV1): ProjectSnapshotV1 {
    let display = base;
    for (const edit of pending) {
      try {
        display = reduceEditCommand(display, edit.command);
      } catch {
        // The service will reject it too; the failure is reported then.
      }
    }
    return display === base ? base : deepFreeze(display);
  }

  /** Shows confirmed state plus pending edits. */
  function publish(announcement?: string | null): void {
    if (confirmed === null) return;
    const display = displayedSnapshot(confirmed);
    setState((current) => {
      const duration = activeVariant(display)?.durationUs ?? 0;
      const changed = current.project.snapshot !== display;
      return {
        ...current,
        project: {
          status: "ready",
          requestedProjectId: display.projectId,
          snapshot: display,
          error: null,
        },
        pendingEdits: pending.length,
        selection: { clips: pruneSelection(current.selection.clips, display) },
        playheadUs: Math.min(current.playheadUs, duration),
        previewEpoch: changed ? current.previewEpoch + 1 : current.previewEpoch,
        editAnnouncement: announcement === undefined ? current.editAnnouncement : announcement,
      };
    });
  }

  function acceptSnapshot(snapshot: ProjectSnapshotV1, announcement?: string | null): void {
    const frozen = deepFreeze(snapshot);
    if (
      confirmed !== null &&
      confirmed.projectId === frozen.projectId &&
      confirmed.revision > frozen.revision
    ) {
      // An older response arrived after a newer one; keep the newer authoritative state.
      return;
    }
    confirmed = frozen;
    mediaUrls.setSnapshot(frozen);
    publish(announcement);
  }

  function upsertPlan(plan: EditPlanV1): void {
    setState((current) => {
      const plans = current.ai.plans;
      const index = plans.findIndex((item) => item.id === plan.id);
      // A response can arrive after a newer event (a plan finishes milliseconds after it
      // is created); never go back to an older state.
      if (index >= 0 && (plans[index]?.updatedAt ?? "") > plan.updatedAt) return current;
      if (
        index >= 0 &&
        plans[index]?.updatedAt === plan.updatedAt &&
        plans[index]?.status === plan.status
      ) {
        return current;
      }
      const next =
        index >= 0
          ? plans.map((item, position) => (position === index ? plan : item))
          : [...plans, plan];
      return { ...current, ai: { ...current.ai, plans: deepFreeze(next) } };
    });
  }

  function upsertToolCall(call: ToolCallRecordV1): void {
    setState((current) => {
      const calls = current.mcp.toolCalls;
      const index = calls.findIndex((item) => item.id === call.id);
      const existing = index >= 0 ? calls[index] : undefined;
      // Events and responses can arrive out of order; never go back to an older state.
      if (existing !== undefined && existing.updatedAt > call.updatedAt) return current;
      if (existing?.updatedAt === call.updatedAt && existing.status === call.status) return current;
      const next =
        index >= 0
          ? calls.map((item, position) => (position === index ? call : item))
          : [...calls, call];
      return { ...current, mcp: { ...current.mcp, toolCalls: deepFreeze(next) } };
    });
  }

  function upsertMediaJob(job: MediaJobV1): void {
    setState((current) => {
      const jobs = current.mediaJobs;
      const index = jobs.findIndex((item) => item.id === job.id);
      const existing = index >= 0 ? jobs[index] : undefined;
      if (existing !== undefined && existing.updatedAt > job.updatedAt) return current;
      if (existing !== undefined && JSON.stringify(existing) === JSON.stringify(job))
        return current;
      const next =
        index >= 0
          ? jobs.map((item, position) => (position === index ? job : item))
          : [...jobs, job];
      return { ...current, mediaJobs: deepFreeze(next) };
    });
  }

  function upsertRender(job: RenderJobV1): void {
    setState((current) => {
      const jobs = current.renders.jobs;
      const index = jobs.findIndex((item) => item.id === job.id);
      const existing = index >= 0 ? jobs[index] : undefined;
      if (existing !== undefined && existing.updatedAt > job.updatedAt) return current;
      if (existing !== undefined && JSON.stringify(existing) === JSON.stringify(job))
        return current;
      const next =
        index >= 0
          ? jobs.map((item, position) => (position === index ? job : item))
          : [...jobs, job];
      return { ...current, renders: { ...current.renders, jobs: deepFreeze(next) } };
    });
  }

  function upsertMcpServer(server: McpProjectServerV1): void {
    setState((current) => {
      const items = current.mcp.servers.items;
      const index = items.findIndex((item) => item.server.id === server.server.id);
      const next =
        index >= 0
          ? items.map((item, position) => (position === index ? server : item))
          : [...items, server];
      return {
        ...current,
        mcp: { ...current.mcp, servers: { ...current.mcp.servers, items: deepFreeze(next) } },
      };
    });
  }

  function announceMcp(announcement: string): void {
    setState((current) => ({ ...current, mcp: { ...current.mcp, announcement } }));
  }

  function upsertTranscription(operation: TranscriptionV1): void {
    setState((current) => {
      const operations = current.transcription.operations;
      const index = operations.findIndex((item) => item.id === operation.id);
      if (index >= 0 && (operations[index]?.updatedAt ?? "") >= operation.updatedAt) return current;
      const next =
        index >= 0
          ? operations.map((item, position) => (position === index ? operation : item))
          : [...operations, operation];
      return {
        ...current,
        transcription: { ...current.transcription, operations: deepFreeze(next) },
      };
    });
  }

  function resetOptimistic(): void {
    confirmed = null;
    pending = [];
  }

  function reportError(error: unknown): StructuredError {
    const structured = toServiceError(error).toStructured();
    setState((current) => ({ ...current, lastError: structured }));
    return structured;
  }

  function handleEvent(event: WebSocketEventV1): void {
    switch (event.type) {
      case "project.revision_changed": {
        const snapshot = state.project.snapshot;
        if (snapshot === null || event.payload.revision <= snapshot.revision) return;
        if (ownCommandIds.has(event.payload.commandId)) return;
        void resync("revision_gap");
        return;
      }
      case "preview.invalidated":
        setState((current) => ({ ...current, previewEpoch: current.previewEpoch + 1 }));
        return;
      case "transcription.changed":
        upsertTranscription(event.payload);
        return;
      case "ai.plan_changed":
        upsertPlan(event.payload);
        return;
      case "mcp.tool_call_changed":
        upsertToolCall(event.payload);
        return;
      case "job.changed":
        if (event.payload.kind === "render") upsertRender(event.payload);
        else upsertMediaJob(event.payload);
        return;
      case "project.autosave_changed":
        setState((current) => ({
          ...current,
          autosave: {
            status: event.payload.status,
            // Keep the last good snapshot while a newer autosave is pending or failing.
            snapshotId: event.payload.snapshotId ?? current.autosave.snapshotId,
            failureCode: event.payload.status === "failed" ? event.payload.failureCode : null,
          },
        }));
        return;
      default:
        // Job and render events are consumed by later feature panels.
        return;
    }
  }

  function connect(projectId: string): void {
    connection?.stop();
    connection = null;
    if (options.connectEvents === undefined) return;
    const generation = sessionGeneration;
    connection = options.connectEvents(projectId, {
      getKnownRevision: () => state.project.snapshot?.revision ?? null,
      onEvent: (event) => {
        if (generation === sessionGeneration) handleEvent(event);
      },
      onResync: (reason) => {
        if (generation === sessionGeneration) void resync(reason);
      },
      onStatusChange: (status) => {
        if (generation === sessionGeneration)
          setState((current) => ({ ...current, connection: status }));
      },
    });
  }

  function enqueueMutation<T>(run: () => Promise<T>): Promise<T> {
    const result = mutationQueue.then(run, run);
    mutationQueue = result.catch(() => undefined);
    return result;
  }

  function requireOpenProject(): ProjectSnapshotV1 {
    const snapshot = state.project.snapshot;
    if (snapshot === null) {
      throw clientError(CLIENT_ERROR_CODES.noProjectOpen, "Open a project before editing.");
    }
    return snapshot;
  }

  async function handleMutationFailure(error: unknown, generation: number): Promise<void> {
    if (generation !== sessionGeneration) return;
    const structured = reportError(error);
    if (structured.code === SERVICE_ERROR_CODES.revisionConflict) await resync("revision_gap");
  }

  async function openWith(
    kind: "create_project" | "open_project",
    label: string,
    requestedProjectId: string | null,
    load: () => Promise<ProjectSnapshotV1>,
  ): Promise<void> {
    connection?.stop();
    connection = null;
    sessionGeneration += 1;
    const generation = sessionGeneration;
    ownCommandIds.clear();
    resetOptimistic();
    setState((current) => ({
      ...current,
      project: { status: "loading", requestedProjectId, snapshot: null, error: null },
      selection: { clips: [] },
      pendingEdits: 0,
      editAnnouncement: null,
      playheadUs: 0,
      media: INITIAL_EDITOR_STATE.media,
      preview: INITIAL_EDITOR_STATE.preview,
      transcription: {
        ...INITIAL_EDITOR_STATE.transcription,
        providers: current.transcription.providers,
      },
      ai: { ...INITIAL_EDITOR_STATE.ai, providers: current.ai.providers },
      mcp: INITIAL_EDITOR_STATE.mcp,
      renders: INITIAL_EDITOR_STATE.renders,
      mediaJobs: INITIAL_EDITOR_STATE.mediaJobs,
      save: INITIAL_EDITOR_STATE.save,
      autosave: INITIAL_EDITOR_STATE.autosave,
      connection: "idle",
      lastError: null,
    }));
    const operationId = beginOperation(kind, label);
    try {
      const snapshot = await load();
      if (generation !== sessionGeneration) return;
      acceptSnapshot(snapshot);
      setState((current) => ({
        ...current,
        save: { ...current.save, lastSavedRevision: snapshot.revision },
        preview: { ...current.preview, quality: snapshot.settings.previewQuality },
      }));
      connect(snapshot.projectId);
      void client.listAiPlans(snapshot.projectId).then(
        (plans) => {
          if (generation !== sessionGeneration) return;
          for (const plan of plans) upsertPlan(plan);
        },
        () => undefined,
      );
      void client.listMediaJobs(snapshot.projectId).then(
        (jobs) => {
          if (generation !== sessionGeneration) return;
          for (const job of jobs) upsertMediaJob(job);
        },
        () => undefined,
      );
      void client.listRenders(snapshot.projectId).then(
        (jobs) => {
          if (generation !== sessionGeneration) return;
          for (const job of jobs) upsertRender(job);
        },
        () => undefined,
      );
      void client.listToolCalls(snapshot.projectId).then(
        (calls) => {
          if (generation !== sessionGeneration) return;
          for (const call of calls) upsertToolCall(call);
        },
        () => undefined,
      );
      void client.listTranscriptions(snapshot.projectId).then(
        (operations) => {
          if (generation !== sessionGeneration) return;
          for (const operation of operations) upsertTranscription(operation);
        },
        () => undefined,
      );
    } catch (error) {
      if (generation !== sessionGeneration) return;
      const structured = toServiceError(error).toStructured();
      setState((current) => ({
        ...current,
        project: { status: "error", requestedProjectId, snapshot: null, error: structured },
      }));
    } finally {
      endOperation(operationId);
    }
  }

  async function resync(reason: ResyncReason = "reconnected"): Promise<void> {
    const snapshot = state.project.snapshot;
    if (snapshot === null) return;
    const generation = sessionGeneration;
    const operationId = beginOperation(
      "resync",
      reason === "reconnected" ? "Refreshing after reconnect" : "Refreshing project",
    );
    try {
      const latest = await client.loadProject(snapshot.projectId);
      if (generation === sessionGeneration) acceptSnapshot(latest);
    } catch (error) {
      if (generation === sessionGeneration) reportError(error);
    } finally {
      endOperation(operationId);
    }
  }

  async function runHistory(action: "undo" | "redo"): Promise<boolean> {
    return enqueueMutation(async () => {
      const allowed = action === "undo" ? canUndo(state) : canRedo(state);
      if (!allowed) return false;
      const snapshot = confirmed ?? requireOpenProject();
      const generation = sessionGeneration;
      const operationId = beginOperation(action, action === "undo" ? "Undo" : "Redo");
      try {
        const input = { expectedRevision: snapshot.revision, idempotencyKey: createId() };
        const next =
          action === "undo"
            ? await client.undo(snapshot.projectId, input)
            : await client.redo(snapshot.projectId, input);
        if (generation !== sessionGeneration) return false;
        const entries = snapshot.history.entries;
        const entry =
          entries[action === "undo" ? snapshot.history.cursor - 1 : snapshot.history.cursor];
        const label = entry === undefined ? "edit" : commandLabel(entry.envelope.command.type);
        acceptSnapshot(next, `${action === "undo" ? "Undid" : "Redid"} ${label}.`);
        return true;
      } catch (error) {
        await handleMutationFailure(error, generation);
        return false;
      } finally {
        endOperation(operationId);
      }
    });
  }

  async function loadProjects(): Promise<void> {
    setState((current) => ({
      ...current,
      projects: { ...current.projects, status: "loading", error: null },
    }));
    const operationId = beginOperation("list_projects", "Loading projects");
    try {
      const items = await client.listProjects();
      setState((current) => ({
        ...current,
        projects: { status: "ready", items: deepFreeze(items), error: null },
      }));
    } catch (error) {
      const structured = toServiceError(error).toStructured();
      setState((current) => ({
        ...current,
        projects: { ...current.projects, status: "error", error: structured },
      }));
    } finally {
      endOperation(operationId);
    }
  }

  async function loadTrash(): Promise<void> {
    setState((current) => ({
      ...current,
      trash: { ...current.trash, status: "loading", error: null },
    }));
    try {
      const items = await client.listTrash();
      setState((current) => ({
        ...current,
        trash: { ...current.trash, status: "ready", items: deepFreeze(items), error: null },
      }));
    } catch (error) {
      const structured = toServiceError(error).toStructured();
      setState((current) => ({
        ...current,
        trash: { ...current.trash, status: "error", error: structured },
      }));
    }
  }

  /** Runs one trash action, then reloads both lists so they agree with the service. */
  async function trashAction(
    label: string,
    action: () => Promise<unknown>,
    announcement: string,
  ): Promise<StructuredError | null> {
    const operationId = beginOperation("trash", label);
    try {
      await action();
      setState((current) => ({ ...current, trash: { ...current.trash, announcement } }));
      return null;
    } catch (error) {
      return toServiceError(error).toStructured();
    } finally {
      endOperation(operationId);
      await Promise.all([loadProjects(), loadTrash()]);
    }
  }

  function projectName(projectId: string): string {
    const current = store.getState();
    return (
      current.projects.items.find((item) => item.projectId === projectId)?.name ??
      current.trash.items.find((item) => item.projectId === projectId)?.name ??
      "The project"
    );
  }

  const store: EditorStore = {
    getState: () => state,

    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    loadProjects,

    createProject(name) {
      const trimmed = name.trim();
      return openWith("create_project", `Creating ${trimmed}`, null, () =>
        client.createProject({ name: trimmed, autosaveInactivityMs }),
      );
    },

    openProject(projectId) {
      return openWith("open_project", "Opening project", projectId, () =>
        client.loadProject(projectId),
      );
    },

    loadTrash,

    trashProject(projectId) {
      const name = projectName(projectId);
      return trashAction(
        `Moving ${name} to the trash`,
        () => client.trashProject(projectId),
        `${name} was moved to the trash. You can restore it from the trash.`,
      );
    },

    restoreProject(projectId) {
      const name = projectName(projectId);
      return trashAction(
        `Restoring ${name}`,
        () => client.restoreProject(projectId),
        `${name} was restored to your projects.`,
      );
    },

    deleteProjectPermanently(projectId) {
      const name = projectName(projectId);
      return trashAction(
        `Deleting ${name}`,
        () => client.deleteProjectPermanently(projectId),
        `${name} was deleted permanently. Its media files were kept.`,
      );
    },

    closeProject() {
      connection?.stop();
      connection = null;
      sessionGeneration += 1;
      ownCommandIds.clear();
      resetOptimistic();
      setState((current) => ({
        ...INITIAL_EDITOR_STATE,
        projects: current.projects,
        trash: current.trash,
        recovery: current.recovery,
        timelineView: current.timelineView,
        pendingOperations: current.pendingOperations.filter(
          (operation) => operation.kind === "list_projects" || operation.kind === "trash",
        ),
      }));
    },

    dispatchCommand(command) {
      // Reversible edits show at once and are reconciled with the service's answer.
      const edit = { id: createId(), command };
      const optimistic = confirmed !== null && state.project.status === "ready";
      if (optimistic) {
        pending = [...pending, edit];
        publish();
      }
      const dropEdit = () => {
        pending = pending.filter((item) => item !== edit);
      };
      return enqueueMutation(async () => {
        const generation = sessionGeneration;
        let operationId: string | null = null;
        let commandId: string | null = null;
        try {
          const snapshot = confirmed ?? requireOpenProject();
          const envelope: CommandEnvelopeV1 = {
            id: createId(),
            idempotencyKey: createId(),
            expectedRevision: snapshot.revision,
            actor: "creator",
            command,
          };
          commandId = envelope.id;
          ownCommandIds.add(commandId);
          operationId = beginOperation("command", command.type);
          const next = await client.applyCommand(snapshot.projectId, envelope);
          if (generation !== sessionGeneration) return false;
          dropEdit();
          acceptSnapshot(next, removedTransitionsAnnouncement(command, snapshot, next));
          return true;
        } catch (error) {
          if (generation === sessionGeneration && optimistic) {
            dropEdit();
            publish(`The ${commandLabel(command.type)} was not applied and has been undone.`);
          }
          await handleMutationFailure(error, generation);
          return false;
        } finally {
          // Once the response is applied, the event client drops this revision as stale.
          if (commandId !== null) ownCommandIds.delete(commandId);
          if (operationId !== null) endOperation(operationId);
        }
      });
    },

    importAssets(sourceUris) {
      // Imports are pessimistic: assets appear only after the service registers them.
      return enqueueMutation(async () => {
        const snapshot = state.project.snapshot;
        const uris = sourceUris.map((uri) => uri.trim()).filter((uri) => uri.length > 0);
        if (snapshot === null || uris.length === 0) return null;
        const generation = sessionGeneration;
        setState((current) => ({ ...current, media: { ...current.media, importing: true } }));
        const operationId = beginOperation(
          "import_assets",
          uris.length === 1 ? "Importing 1 file" : `Importing ${String(uris.length)} files`,
        );
        try {
          const result = deepFreeze(
            await client.importAssets(snapshot.projectId, {
              sourceUris: uris,
              idempotencyKey: createId(),
            }),
          );
          if (generation !== sessionGeneration) return null;
          setState((current) => ({ ...current, media: { importing: false, lastImport: result } }));
          if (result.accepted.length > 0) {
            const latest = await client.loadProject(snapshot.projectId);
            if (generation === sessionGeneration) acceptSnapshot(latest);
          }
          return result;
        } catch (error) {
          if (generation !== sessionGeneration) return null;
          setState((current) => ({ ...current, media: { ...current.media, importing: false } }));
          reportError(error);
          return null;
        } finally {
          endOperation(operationId);
        }
      });
    },

    async measureClipLoudness(ref) {
      const snapshot = state.project.snapshot;
      const clip = activeVariant(snapshot)
        ?.tracks.find((track) => track.id === ref.trackId)
        ?.clips.find((item) => item.id === ref.clipId);
      if (snapshot === null || clip?.assetId == null) return { ok: false as const, error: null };
      const operationId = beginOperation("import_assets", "Measuring loudness");
      try {
        const loudness = await client.measureLoudness(
          snapshot.projectId,
          clip.assetId,
          clip.sourceStartUs,
          clip.sourceDurationUs,
        );
        return { ok: true as const, loudness };
      } catch (error) {
        return { ok: false as const, error: toServiceError(error).toStructured() };
      } finally {
        endOperation(operationId);
      }
    },

    cleanClipAudio(ref, options) {
      return enqueueMutation(async () => {
        const snapshot = state.project.snapshot;
        const variant = snapshot === null ? undefined : activeVariant(snapshot);
        const clip = variant?.tracks
          .find((track) => track.id === ref.trackId)
          ?.clips.find((item) => item.id === ref.clipId);
        if (snapshot === null || variant === undefined || clip?.assetId == null) {
          return { ok: false as const, error: null };
        }
        const generation = sessionGeneration;
        const operationId = beginOperation("import_assets", "Cleaning up the sound");
        try {
          const result = await client.cleanAudio(snapshot.projectId, {
            assetId: clip.assetId,
            ...options,
          });
          const cleaned = result.accepted[0]?.asset;
          if (generation !== sessionGeneration || cleaned === undefined) {
            return { ok: false as const, error: null };
          }
          const latest = await client.loadProject(snapshot.projectId);
          if (generation !== sessionGeneration) return { ok: false as const, error: null };
          acceptSnapshot(latest);
          return { ok: true as const, from: clip.assetId, to: cleaned.id };
        } catch (error) {
          return { ok: false as const, error: toServiceError(error).toStructured() };
        } finally {
          endOperation(operationId);
        }
      }).then(async (saved) => {
        if (!saved.ok) return saved;
        const current = state.project.snapshot;
        const variant = activeVariant(current);
        const clips =
          variant?.tracks
            .flatMap((track) => track.clips)
            .filter((item) => item.assetId === saved.from).length ?? 0;
        const done = await store.dispatchCommand({
          type: "replace_clip_asset",
          variantId: current?.activeVariantId ?? "",
          fromAssetId: saved.from,
          toAssetId: saved.to,
        });
        return done ? { ok: true as const, clips } : { ok: false as const, error: null };
      });
    },

    insertFreezeFrame(ref, atUs, durationUs) {
      return enqueueMutation(async () => {
        const snapshot = state.project.snapshot;
        const variant = snapshot === null ? undefined : activeVariant(snapshot);
        const clip = variant?.tracks
          .find((track) => track.id === ref.trackId)
          ?.clips.find((item) => item.id === ref.clipId);
        if (snapshot === null || variant === undefined || clip?.assetId == null) {
          return { ok: false as const, error: null };
        }
        const generation = sessionGeneration;
        const operationId = beginOperation("import_assets", "Saving the frame");
        try {
          const offsetUs = Math.min(
            Math.max(0, atUs - clip.timelineStartUs),
            clip.timelineDurationUs - 1,
          );
          const sourceTimeUs =
            clip.sourceStartUs +
            Math.floor((clip.sourceDurationUs * offsetUs) / clip.timelineDurationUs);
          const result = await client.captureFrame(snapshot.projectId, clip.assetId, sourceTimeUs);
          const picture = result.accepted[0]?.asset;
          if (generation !== sessionGeneration || picture === undefined) {
            return { ok: false as const, error: null };
          }
          const latest = await client.loadProject(snapshot.projectId);
          if (generation !== sessionGeneration) return { ok: false as const, error: null };
          acceptSnapshot(latest);
          // The picture is placed like the video (crop, position, reframing), so the
          // freeze looks like the moment it holds.
          return { ok: true as const, picture: picture.id, transform: clip.transform };
        } catch (error) {
          return { ok: false as const, error: toServiceError(error).toStructured() };
        } finally {
          endOperation(operationId);
        }
      }).then(async (saved) => {
        if (!saved.ok) return saved;
        const frameId = createId();
        const done = await store.dispatchCommand({
          type: "insert_freeze_frame",
          variantId: state.project.snapshot?.activeVariantId ?? "",
          trackId: ref.trackId,
          clipId: ref.clipId,
          atUs,
          rightClipId: createId(),
          frame: {
            id: frameId,
            assetId: saved.picture,
            timelineStartUs: atUs,
            timelineDurationUs: durationUs,
            sourceStartUs: 0,
            sourceDurationUs: durationUs,
            transform: saved.transform,
            gain: null,
            generatedContent: null,
          },
        });
        if (!done) return { ok: false as const, error: null };
        store.setSelection([{ trackId: ref.trackId, clipId: frameId }]);
        return { ok: true as const };
      });
    },

    importSlides(sourceUri, durationUs) {
      return enqueueMutation(async () => {
        const snapshot = state.project.snapshot;
        const uri = sourceUri.trim();
        if (snapshot === null || uri.length === 0) return { ok: false as const, error: null };
        const generation = sessionGeneration;
        setState((current) => ({ ...current, media: { ...current.media, importing: true } }));
        const operationId = beginOperation("import_assets", "Importing slides");
        try {
          const result = deepFreeze(await client.importSlides(snapshot.projectId, uri));
          if (generation !== sessionGeneration) return { ok: false as const, error: null };
          setState((current) => ({ ...current, media: { importing: false, lastImport: result } }));
          const latest = await client.loadProject(snapshot.projectId);
          if (generation !== sessionGeneration) return { ok: false as const, error: null };
          acceptSnapshot(latest);
          return {
            ok: true as const,
            assetIds: result.accepted.map((entry) => entry.asset.id),
          };
        } catch (error) {
          if (generation === sessionGeneration) {
            setState((current) => ({ ...current, media: { ...current.media, importing: false } }));
          }
          return { ok: false as const, error: toServiceError(error).toStructured() };
        } finally {
          endOperation(operationId);
        }
      }).then(async (saved) => {
        if (!saved.ok) return saved;
        const current = state.project.snapshot;
        if (current === null) return { ok: false as const, error: null };
        const clipIds = saved.assetIds.map(() => createId());
        const placed = buildAddSlidesCommands(
          current,
          saved.assetIds,
          state.playheadUs,
          durationUs,
          {
            clipIds,
            trackId: `track-video-${createId()}`,
          },
        );
        if (!placed.ok) {
          setState((now) => ({ ...now, editAnnouncement: placed.reason }));
          return { ok: false as const, error: null };
        }
        for (const command of placed.commands) {
          if (!(await store.dispatchCommand(command))) return { ok: false as const, error: null };
        }
        store.setSelection(clipIds.map((clipId) => ({ trackId: placed.trackId, clipId })));
        const count = saved.assetIds.length;
        setState((now) => ({
          ...now,
          editAnnouncement: `Added ${String(count)} slide${count === 1 ? "" : "s"} to the timeline.`,
        }));
        return { ok: true as const, slides: count };
      });
    },

    saveRecording(recording, kind = "voice") {
      return enqueueMutation(async () => {
        const snapshot = state.project.snapshot;
        if (snapshot === null) return { ok: false as const, error: null };
        const generation = sessionGeneration;
        const operationId = beginOperation("import_assets", "Saving the recording");
        try {
          const result = deepFreeze(
            await client.uploadRecording(snapshot.projectId, recording, kind),
          );
          const asset = result.accepted[0]?.asset;
          if (generation !== sessionGeneration || asset === undefined) {
            return { ok: false as const, error: null };
          }
          const latest = await client.loadProject(snapshot.projectId);
          if (generation === sessionGeneration) acceptSnapshot(latest);
          return { ok: true as const, asset };
        } catch (error) {
          return { ok: false as const, error: toServiceError(error).toStructured() };
        } finally {
          endOperation(operationId);
        }
      });
    },

    newId: () => createId(),

    mediaUrl: (assetId) =>
      state.project.snapshot === null ? Promise.resolve(null) : mediaUrls.resolve(assetId),

    setZoom(zoomIndex) {
      const next = clampZoomIndex(zoomIndex);
      setState((current) =>
        current.timelineView.zoomIndex === next
          ? current
          : { ...current, timelineView: { ...current.timelineView, zoomIndex: next } },
      );
    },

    async loadAiProviders() {
      if (state.ai.providers.status === "loading") return;
      setState((current) => ({
        ...current,
        ai: { ...current.ai, providers: { ...current.ai.providers, status: "loading" } },
      }));
      try {
        const items = deepFreeze(await client.listAiProviders());
        setState((current) => ({
          ...current,
          ai: { ...current.ai, providers: { status: "ready", items } },
        }));
      } catch (error) {
        reportError(error);
        setState((current) => ({
          ...current,
          ai: { ...current.ai, providers: { ...current.ai.providers, status: "error" } },
        }));
      }
    },

    async prepareAiPlan(providerId, ranges) {
      const snapshot = state.project.snapshot;
      if (snapshot === null) return null;
      try {
        return await client.createAiDisclosure(snapshot.projectId, {
          providerId,
          selectedRanges: [...ranges],
          idempotencyKey: createId(),
        });
      } catch (error) {
        reportError(error);
        return null;
      }
    },

    async startAiPlan(disclosure, request) {
      const snapshot = state.project.snapshot;
      if (snapshot === null || snapshot.projectId !== disclosure.projectId) return null;
      if (state.pendingEdits > 0) {
        setState((current) => ({
          ...current,
          editAnnouncement: "Wait for your edits to finish saving, then ask for a plan.",
        }));
        return null;
      }
      const operationId = beginOperation("ai_plan", "Asking for a plan");
      try {
        const plan = await client.createAiPlan(snapshot.projectId, {
          request,
          expectedRevision: snapshot.revision,
          selectedRanges: [...disclosure.selectedRanges],
          disclosureRecordId: disclosure.id,
          idempotencyKey: createId(),
        });
        upsertPlan(plan);
        return plan;
      } catch (error) {
        reportError(error);
        return null;
      } finally {
        endOperation(operationId);
      }
    },

    async decideAiItem(planId, itemId, decision) {
      const snapshot = state.project.snapshot;
      if (snapshot === null) return false;
      if (state.pendingEdits > 0) {
        setState((current) => ({
          ...current,
          editAnnouncement: "Wait for your edits to finish saving, then decide on this change.",
        }));
        return false;
      }
      const summary = state.ai.plans
        .find((plan) => plan.id === planId)
        ?.items.find((item) => item.id === itemId)?.summary;
      const operationId = beginOperation(
        "ai_decision",
        decision === "approved" ? "Applying change" : "Rejecting change",
      );
      try {
        const response = await client.decideAiPlan(snapshot.projectId, planId, {
          decisions: [{ itemId, decision }],
          expectedRevision: snapshot.revision,
          idempotencyKey: createId(),
        });
        upsertPlan(response.plan);
        const outcome = response.results.find((result) => result.itemId === itemId);
        setState((current) => ({
          ...current,
          editAnnouncement:
            outcome?.outcome === "applied"
              ? `Applied: ${summary ?? "change"}. You can undo it.`
              : outcome?.outcome === "rejected"
                ? `Rejected: ${summary ?? "change"}. The project is unchanged.`
                : `Not applied: ${outcome?.message ?? "this change is out of date"}`,
        }));
        // Applied items change the project; fetch the authoritative snapshot.
        await resync("revision_gap");
        return outcome?.outcome !== "stale";
      } catch (error) {
        await handleMutationFailure(error, sessionGeneration);
        return false;
      } finally {
        endOperation(operationId);
      }
    },

    async reframeClip(clipId, subject, atSourceUs) {
      const snapshot = state.project.snapshot;
      if (snapshot === null) return false;
      if (state.pendingEdits > 0) {
        setState((current) => ({
          ...current,
          editAnnouncement: "Wait for your edits to finish saving, then reframe.",
        }));
        return false;
      }
      const generation = sessionGeneration;
      const operationId = beginOperation("reframe", "Following the subject");
      try {
        const next = await client.reframeClip(snapshot.projectId, {
          variantId: snapshot.activeVariantId,
          clipId,
          subject,
          designatedAtSourceUs: Math.max(0, Math.round(atSourceUs)),
          expectedRevision: snapshot.revision,
          idempotencyKey: createId(),
        });
        if (generation !== sessionGeneration) return false;
        const flags =
          next.variants[next.activeVariantId]?.reframes?.[clipId]?.flaggedSourceRanges ?? [];
        acceptSnapshot(
          next,
          flags.length === 0
            ? "Reframed: the subject stays inside the safe zone. You can undo it."
            : `Reframed, with ${String(flags.length)} range${flags.length === 1 ? "" : "s"} flagged for adjustment. You can undo it.`,
        );
        setState((current) => ({ ...current, previewEpoch: current.previewEpoch + 1 }));
        return true;
      } catch (error) {
        await handleMutationFailure(error, generation);
        return false;
      } finally {
        endOperation(operationId);
      }
    },

    async mediaJobAction(jobId, action) {
      const snapshot = state.project.snapshot;
      if (snapshot === null) return false;
      try {
        upsertMediaJob(await client.mediaJobAction(snapshot.projectId, jobId, action));
        return true;
      } catch (error) {
        reportError(error);
        return false;
      }
    },

    async loadExportOptions() {
      const snapshot = state.project.snapshot;
      if (snapshot === null) return;
      const generation = sessionGeneration;
      setState((current) => ({
        ...current,
        renders: { ...current.renders, options: { ...current.renders.options, status: "loading" } },
      }));
      try {
        const value = deepFreeze(await client.getExportOptions(snapshot.projectId));
        if (generation !== sessionGeneration) return;
        setState((current) => ({
          ...current,
          renders: { ...current.renders, options: { status: "ready", value } },
        }));
      } catch (error) {
        if (generation !== sessionGeneration) return;
        reportError(error);
        setState((current) => ({
          ...current,
          renders: { ...current.renders, options: { ...current.renders.options, status: "error" } },
        }));
      }
    },

    async startRender(input) {
      const snapshot = state.project.snapshot;
      if (snapshot === null) return null;
      if (state.pendingEdits > 0) {
        setState((current) => ({
          ...current,
          editAnnouncement: "Wait for your edits to finish saving, then export.",
        }));
        return null;
      }
      const operationId = beginOperation("render", "Starting export");
      try {
        const job = await client.createRender(snapshot.projectId, {
          projectRevision: snapshot.revision,
          variantId: input.variantId,
          preset: input.preset,
          fileName: input.fileName,
          ...(input.stillAtUs === undefined || input.stillAtUs === null
            ? {}
            : { stillAtUs: input.stillAtUs }),
          ...(input.burnCaptions === false ? { burnCaptions: false } : {}),
          ...(input.range === undefined ? {} : { range: input.range }),
          idempotencyKey: createId(),
        });
        upsertRender(job);
        if (input.quiet === true) return job;
        setState((current) => ({
          ...current,
          editAnnouncement:
            job.stillAtUs === undefined || job.stillAtUs === null
              ? `Export of ${job.fileName} started. You can keep editing; the export uses the project as it is now.`
              : `Saving the frame as the picture ${job.fileName}. You can keep editing.`,
        }));
        return job;
      } catch (error) {
        await handleMutationFailure(error, sessionGeneration);
        return null;
      } finally {
        endOperation(operationId);
      }
    },

    async cancelRender(renderId) {
      const snapshot = state.project.snapshot;
      if (snapshot === null) return false;
      try {
        upsertRender(await client.cancelRender(snapshot.projectId, renderId));
        return true;
      } catch (error) {
        reportError(error);
        return false;
      }
    },

    fontCoverage(file) {
      let coverage = fontCoverages.get(file);
      if (coverage === undefined) {
        coverage = client.getFontFile(file).then(
          (bytes) => {
            try {
              return fontCoverage(new Uint8Array(bytes));
            } catch {
              return null;
            }
          },
          () => null,
        );
        // A failed load is tried again next time.
        void coverage.then((ranges) => {
          if (ranges === null) fontCoverages.delete(file);
        });
        fontCoverages.set(file, coverage);
      }
      return coverage;
    },

    async renderFileUrl(renderId, download) {
      const snapshot = state.project.snapshot;
      if (snapshot === null) return null;
      try {
        return (await client.getRenderFileUrl(snapshot.projectId, renderId, download)).url;
      } catch (error) {
        reportError(error);
        return null;
      }
    },

    async thumbnailUrl(assetId) {
      const snapshot = state.project.snapshot;
      if (snapshot === null) return null;
      try {
        return (await client.getThumbnailUrl(snapshot.projectId, assetId)).url;
      } catch {
        return null;
      }
    },

    waveform(assetId, version) {
      const snapshot = state.project.snapshot;
      if (snapshot === null) return Promise.resolve(null);
      const key = `${snapshot.projectId}\u0000${assetId}\u0000${version}`;
      const cached = waveforms.get(key);
      if (cached !== undefined) return cached;
      const loading = client.getWaveform(snapshot.projectId, assetId).then(
        (peaks) => deepFreeze(peaks),
        () => {
          // Try again on the next request instead of remembering the failure.
          waveforms.delete(key);
          return null;
        },
      );
      waveforms.set(key, loading);
      return loading;
    },

    async listFiles(path) {
      try {
        return { ok: true, listing: await client.listFiles(path) };
      } catch (error) {
        return { ok: false, message: toServiceError(error).message };
      }
    },

    async projectThumbnailUrl(projectId, assetId) {
      try {
        return (await client.getThumbnailUrl(projectId, assetId)).url;
      } catch {
        return null;
      }
    },

    async loadMcpServers() {
      const snapshot = state.project.snapshot;
      if (snapshot === null) return;
      const generation = sessionGeneration;
      setState((current) => ({
        ...current,
        mcp: { ...current.mcp, servers: { ...current.mcp.servers, status: "loading" } },
      }));
      try {
        const items = deepFreeze(await client.listMcpServers(snapshot.projectId));
        if (generation !== sessionGeneration) return;
        setState((current) => ({
          ...current,
          mcp: { ...current.mcp, servers: { status: "ready", items } },
        }));
      } catch (error) {
        if (generation !== sessionGeneration) return;
        reportError(error);
        setState((current) => ({
          ...current,
          mcp: { ...current.mcp, servers: { ...current.mcp.servers, status: "error" } },
        }));
      }
    },

    async addMcpServer(input) {
      if (state.project.snapshot === null) return false;
      const operationId = beginOperation("mcp", "Adding MCP server");
      try {
        const server = await client.createMcpServer({ ...input, idempotencyKey: createId() });
        announceMcp(`Added ${server.name}. It is off for this project until you allow it.`);
        await store.loadMcpServers();
        return true;
      } catch (error) {
        reportError(error);
        return false;
      } finally {
        endOperation(operationId);
      }
    },

    async removeMcpServer(serverId) {
      const name = state.mcp.servers.items.find((item) => item.server.id === serverId)?.server.name;
      const operationId = beginOperation("mcp", "Removing MCP server");
      try {
        await client.removeMcpServer(serverId, createId());
        setState((current) => ({
          ...current,
          mcp: {
            ...current.mcp,
            servers: {
              ...current.mcp.servers,
              items: current.mcp.servers.items.filter((item) => item.server.id !== serverId),
            },
          },
        }));
        announceMcp(`Removed ${name ?? "the server"} and deleted its saved credentials.`);
        return true;
      } catch (error) {
        reportError(error);
        return false;
      } finally {
        endOperation(operationId);
      }
    },

    async setMcpConsent(serverId, decision) {
      const snapshot = state.project.snapshot;
      if (snapshot === null) return false;
      const operationId = beginOperation(
        "mcp",
        decision === "grant" ? "Allowing MCP server" : "Turning off MCP server",
      );
      try {
        const server = await client.decideMcpConsent(snapshot.projectId, serverId, {
          decision,
          idempotencyKey: createId(),
        });
        upsertMcpServer(server);
        announceMcp(
          decision === "grant"
            ? `${server.server.name} is allowed for this project.`
            : `${server.server.name} is off for this project. No further tool calls will be sent to it.`,
        );
        if (decision === "revoke") {
          // Open calls to the server were failed by the service; show their final states.
          for (const call of await client.listToolCalls(snapshot.projectId)) upsertToolCall(call);
        }
        return true;
      } catch (error) {
        reportError(error);
        return false;
      } finally {
        endOperation(operationId);
      }
    },

    async discoverMcpTools(serverId) {
      const snapshot = state.project.snapshot;
      if (snapshot === null) return false;
      const operationId = beginOperation("mcp", "Finding tools");
      try {
        const server = await client.discoverMcpTools(snapshot.projectId, serverId, createId());
        upsertMcpServer(server);
        const count = server.server.tools.length;
        announceMcp(`${server.server.name} offers ${String(count)} tool${count === 1 ? "" : "s"}.`);
        return true;
      } catch (error) {
        reportError(error);
        // The server record holds the latest failure; show it.
        await store.loadMcpServers();
        return false;
      } finally {
        endOperation(operationId);
      }
    },

    async decideToolCall(callId, decision) {
      const snapshot = state.project.snapshot;
      if (snapshot === null) return false;
      const call = state.mcp.toolCalls.find((item) => item.id === callId);
      const operationId = beginOperation(
        "mcp",
        decision === "approved" ? "Approving tool call" : "Denying tool call",
      );
      try {
        const updated = await client.decideToolCall(snapshot.projectId, callId, {
          decision,
          idempotencyKey: createId(),
        });
        upsertToolCall(updated);
        announceMcp(
          decision === "approved"
            ? `Approved ${call?.toolName ?? "the tool call"}. It is being sent to ${call?.destination ?? "the server"}.`
            : `Denied ${call?.toolName ?? "the tool call"}. Nothing was sent.`,
        );
        return true;
      } catch (error) {
        reportError(error);
        return false;
      } finally {
        endOperation(operationId);
      }
    },

    async cancelToolCall(callId) {
      const snapshot = state.project.snapshot;
      if (snapshot === null) return false;
      const operationId = beginOperation("mcp", "Cancelling tool call");
      try {
        const updated = await client.cancelToolCall(snapshot.projectId, callId, createId());
        upsertToolCall(updated);
        announceMcp(`Cancelled ${updated.toolName}.`);
        return true;
      } catch (error) {
        reportError(error);
        return false;
      } finally {
        endOperation(operationId);
      }
    },

    async loadTranscriptionProviders() {
      if (state.transcription.providers.status === "loading") return;
      setState((current) => ({
        ...current,
        transcription: {
          ...current.transcription,
          providers: { ...current.transcription.providers, status: "loading" },
        },
      }));
      try {
        const items = deepFreeze(await client.listTranscriptionProviders());
        setState((current) => ({
          ...current,
          transcription: { ...current.transcription, providers: { status: "ready", items } },
        }));
      } catch (error) {
        reportError(error);
        setState((current) => ({
          ...current,
          transcription: {
            ...current.transcription,
            providers: { ...current.transcription.providers, status: "error" },
          },
        }));
      }
    },

    async prepareTranscription(assetId, providerId, ranges = []) {
      const snapshot = state.project.snapshot;
      if (snapshot === null) return null;
      try {
        return await client.createTranscriptionConsent(snapshot.projectId, {
          providerId,
          assetId,
          ranges: [...ranges],
          idempotencyKey: createId(),
        });
      } catch (error) {
        reportError(error);
        return null;
      }
    },

    async startTranscription(consent, language) {
      const snapshot = state.project.snapshot;
      if (snapshot === null || snapshot.projectId !== consent.projectId) return null;
      const operationId = beginOperation("transcription", "Starting transcription");
      try {
        const operation = await client.startTranscription(snapshot.projectId, {
          assetId: consent.assetId,
          ranges: [...consent.ranges],
          language,
          consentRecordId: consent.id,
          idempotencyKey: createId(),
        });
        upsertTranscription(operation);
        return operation;
      } catch (error) {
        reportError(error);
        return null;
      } finally {
        endOperation(operationId);
      }
    },

    proposeTranscriptRemoval(transcriptId, wordIds) {
      const snapshot = state.project.snapshot;
      const transcript = snapshot?.transcripts[transcriptId];
      if (snapshot === null || transcript === undefined) return false;
      const wanted = new Set(wordIds);
      const words = transcript.segments.flatMap((segment) =>
        segment.words.filter((word) => wanted.has(word.id)),
      );
      if (words.length === 0) return false;
      const sourceRange = {
        startUs: Math.min(...words.map((word) => word.startUs)),
        endUs: Math.max(...words.map((word) => word.endUs)),
      };
      const result = proposeTranscriptRemoval(snapshot, transcript.assetId, sourceRange);
      if (!result.ok) {
        setState((current) => ({ ...current, editAnnouncement: result.reason }));
        return false;
      }
      const proposal: TranscriptProposal = deepFreeze({
        transcriptId,
        assetId: transcript.assetId,
        sourceRange,
        text: words.map((word) => word.text).join(" "),
        wordIds: words.map((word) => word.id),
        ranges: [...result.proposal.ranges],
        removedDurationUs: result.proposal.removedDurationUs,
      });
      setState((current) => ({
        ...current,
        transcription: { ...current.transcription, proposal },
      }));
      return true;
    },

    async importCaptionFile(contents, trackId) {
      const announce = (message: string) =>
        setState((now) => ({ ...now, editAnnouncement: message }));
      let cues: CaptionFileCue[];
      try {
        cues = parseCaptionFile(contents);
      } catch (error) {
        announce(
          error instanceof CaptionFileError ? error.message : "The caption file could not be read.",
        );
        return null;
      }
      let targetId: string | null = trackId;
      if (trackId === "new") {
        const variant = activeVariant(state.project.snapshot);
        if (variant === undefined) return null;
        targetId = `track-caption-${createId()}`;
        const order = Math.max(-1, ...variant.tracks.map((track) => track.order)) + 1;
        const added = await this.dispatchCommand({
          type: "add_track",
          variantId: variant.id,
          track: { id: targetId, kind: "caption", order, rippleEnabled: true },
        });
        if (!added) targetId = null;
      }
      const current = state.project.snapshot;
      const variant = activeVariant(current);
      if (targetId === null || current === null || variant === undefined) return null;
      const existing = variant.tracks.find((track) => track.id === targetId);
      const sample = existing?.clips.find((clip) => clip.generatedContent?.type === "caption");
      const { clips, skipped } = captionClipsFromCues(cues, {
        style:
          sample?.generatedContent?.type === "caption"
            ? { ...sample.generatedContent.style }
            : { ...DEFAULT_CAPTION_STYLE },
        idPrefix: `caption-${createId()}`,
        durationUs: variant.durationUs,
      });
      if (clips.length === 0) {
        announce(
          "None of the captions fall within the timeline, so nothing was imported. Add the video first.",
        );
        return null;
      }
      const applied = await this.dispatchCommand({
        type: "set_caption_clips",
        variantId: variant.id,
        trackId: targetId,
        clips,
      });
      if (!applied) return null;
      announce(
        `Imported ${String(clips.length)} caption${clips.length === 1 ? "" : "s"}.${
          skipped === 0
            ? ""
            : ` ${String(skipped)} ${skipped === 1 ? "was" : "were"} left out: past the end of the timeline, or overlapping the one before.`
        }`,
      );
      return targetId;
    },

    async generateCaptions(transcriptId, trackId) {
      const snapshot = state.project.snapshot;
      const variant = activeVariant(snapshot);
      if (
        snapshot === null ||
        variant === undefined ||
        snapshot.transcripts[transcriptId] === undefined
      ) {
        return null;
      }
      let targetId = trackId;
      if (targetId === "new") {
        targetId = `track-caption-${createId()}`;
        const order = Math.max(-1, ...variant.tracks.map((track) => track.order)) + 1;
        const added = await this.dispatchCommand({
          type: "add_track",
          variantId: variant.id,
          track: { id: targetId, kind: "caption", order, rippleEnabled: true },
        });
        if (!added) return null;
      }
      const current = state.project.snapshot;
      if (current === null) return null;
      const existing = activeVariant(current)?.tracks.find((track) => track.id === targetId);
      const sample = existing?.clips.find((clip) => clip.generatedContent?.type === "caption");
      const style =
        sample?.generatedContent?.type === "caption"
          ? sample.generatedContent.style
          : DEFAULT_CAPTION_STYLE;
      const clips = generateCaptionClips(current, transcriptId, {
        style: { ...style },
        idPrefix: `caption-${createId()}`,
      });
      if (clips.length === 0) {
        setState((now) => ({
          ...now,
          editAnnouncement:
            "No transcribed words are on the timeline, so no captions were created.",
        }));
        return null;
      }
      const applied = await this.dispatchCommand({
        type: "set_caption_clips",
        variantId: current.activeVariantId,
        trackId: targetId,
        clips,
      });
      if (!applied) return null;
      setState((now) => ({
        ...now,
        editAnnouncement: `Created ${String(clips.length)} caption${clips.length === 1 ? "" : "s"}. The transcript is unchanged.`,
      }));
      return targetId;
    },

    dismissTranscriptProposal() {
      setState((current) =>
        current.transcription.proposal === null
          ? current
          : { ...current, transcription: { ...current.transcription, proposal: null } },
      );
    },

    async approveTranscriptProposal() {
      const proposal = state.transcription.proposal;
      const snapshot = state.project.snapshot;
      if (proposal === null || snapshot === null) return false;
      // Recompute against the Timeline as it is now, so edits made meanwhile are respected.
      const result:
        { ok: true; proposal: TranscriptRemovalProposal } | { ok: false; reason: string } =
        proposeTranscriptRemoval(snapshot, proposal.assetId, proposal.sourceRange);
      setState((current) => ({
        ...current,
        transcription: { ...current.transcription, proposal: null },
      }));
      if (!result.ok) {
        setState((current) => ({ ...current, editAnnouncement: result.reason }));
        return false;
      }
      let applied = true;
      for (const command of result.proposal.commands) {
        applied = (await this.dispatchCommand(command)) && applied;
        if (!applied) break;
      }
      if (applied) {
        const first = result.proposal.ranges[0];
        if (first !== undefined) this.setPlayhead(first.startUs);
        const seconds = (result.proposal.removedDurationUs / 1_000_000).toFixed(2);
        setState((current) => ({
          ...current,
          editAnnouncement: `Removed "${proposal.text}" (${seconds} s) and closed the gap.`,
        }));
      }
      return applied;
    },

    setPreviewStatus(status) {
      setState((current) =>
        current.preview.status === status
          ? current
          : {
              ...current,
              preview: { ...current.preview, status },
              // Playing the Timeline ends an animation preview.
              animationPreview: status === "playing" ? null : current.animationPreview,
            },
      );
    },

    setPreviewQuality(quality) {
      setState((current) =>
        current.preview.quality === quality
          ? current
          : { ...current, preview: { ...current.preview, quality, suggestedQuality: null } },
      );
    },

    reportPreviewStats(stats) {
      setState((current) => {
        const preview = current.preview;
        if (
          preview.presentedFrames === stats.presentedFrames &&
          preview.droppedFrames === stats.droppedFrames &&
          preview.suggestedQuality === stats.suggestedQuality
        ) {
          return current;
        }
        return { ...current, preview: { ...preview, ...stats } };
      });
    },

    setSnapping(enabled) {
      setState((current) =>
        current.timelineView.snapping === enabled
          ? current
          : { ...current, timelineView: { ...current.timelineView, snapping: enabled } },
      );
    },

    undo: () => runHistory("undo"),
    redo: () => runHistory("redo"),

    save() {
      // Saves are pessimistic: the status reads "saved" only after the service confirms.
      return enqueueMutation(async () => {
        if (state.project.snapshot === null || isSaving(state)) return false;
        const snapshot = state.project.snapshot;
        const generation = sessionGeneration;
        setState((current) => ({
          ...current,
          save: { ...current.save, status: "saving", error: null },
        }));
        const operationId = beginOperation("save", "Saving project");
        try {
          const result = await client.save(snapshot.projectId, {
            expectedRevision: snapshot.revision,
            idempotencyKey: createId(),
          });
          if (generation !== sessionGeneration) return false;
          setState((current) => ({
            ...current,
            save: {
              status: "saved",
              lastSavedRevision: result.revision,
              lastSavedAt: result.savedAt,
              error: null,
            },
          }));
          return true;
        } catch (error) {
          if (generation !== sessionGeneration) return false;
          const structured = toServiceError(error).toStructured();
          setState((current) => ({
            ...current,
            save: { ...current.save, status: "failed", error: structured },
            lastError: structured,
          }));
          if (structured.code === SERVICE_ERROR_CODES.revisionConflict)
            await resync("revision_gap");
          return false;
        } finally {
          endOperation(operationId);
        }
      });
    },

    resync,

    previewAnimation(ref) {
      const clip = activeVariant(state.project.snapshot)
        ?.tracks.find((track) => track.id === ref.trackId)
        ?.clips.find((item) => item.id === ref.clipId);
      if (clip === undefined) return;
      setState((current) => ({
        ...current,
        preview: {
          ...current.preview,
          status: current.preview.status === "playing" ? "paused" : current.preview.status,
        },
        animationPreview: {
          trackId: ref.trackId,
          clipId: ref.clipId,
          startUs: clip.timelineStartUs,
          endUs: clip.timelineStartUs + clip.timelineDurationUs,
        },
      }));
    },

    stopAnimationPreview() {
      setState((current) =>
        current.animationPreview === null ? current : { ...current, animationPreview: null },
      );
    },

    setOverlayDraft(draft) {
      setState((current) => ({ ...current, overlayDraft: draft }));
    },

    setTransitionTarget(target) {
      setState((current) => ({ ...current, transitionTarget: target }));
    },

    async saveEquation(latex, color, ref) {
      const snapshot = state.project.snapshot;
      if (snapshot === null) return { ok: false as const, error: null };
      const operationId = beginOperation("import_assets", "Making the equation");
      let assetId: string;
      try {
        const result = await client.renderEquation(snapshot.projectId, latex, color);
        const asset = result.accepted[0]?.asset;
        if (asset === undefined) return { ok: false as const, error: null };
        assetId = asset.id;
        acceptSnapshot(await client.loadProject(snapshot.projectId));
      } catch (error) {
        return { ok: false as const, error: toServiceError(error).toStructured() };
      } finally {
        endOperation(operationId);
      }
      const current = state.project.snapshot;
      if (current === null) return { ok: false as const, error: null };
      if (ref !== undefined) {
        const done = await store.dispatchCommand({
          type: "set_clip_equation",
          variantId: current.activeVariantId,
          trackId: ref.trackId,
          clipId: ref.clipId,
          assetId,
          equation: { latex, color },
        });
        if (done) setState((now) => ({ ...now, editAnnouncement: "The equation is changed." }));
        return done ? { ok: true as const, ref } : { ok: false as const, error: null };
      }
      const clipId = createId();
      const placed = buildAddEquation(current, assetId, { latex, color }, state.playheadUs, {
        clipId,
        trackId: createId(),
      });
      if (!placed.ok) return { ok: false as const, error: null };
      for (const command of placed.commands) {
        if (!(await store.dispatchCommand(command))) return { ok: false as const, error: null };
      }
      const added = { trackId: placed.trackId, clipId };
      store.setSelection([added]);
      setState((now) => ({
        ...now,
        editAnnouncement:
          "Added the equation at the playhead. Drag it on the Preview to move it, or trim it on the Timeline.",
      }));
      return { ok: true as const, ref: added };
    },

    async scanClipPrivacy(ref) {
      const snapshot = state.project.snapshot;
      const clip = activeVariant(snapshot)
        ?.tracks.find((track) => track.id === ref.trackId)
        ?.clips.find((item) => item.id === ref.clipId);
      if (snapshot === null || clip?.assetId == null) return { ok: false as const, error: null };
      const operationId = beginOperation("import_assets", "Looking for private information");
      try {
        const result = await client.scanPrivacy(snapshot.projectId, {
          assetId: clip.assetId,
          sourceStartUs: clip.sourceStartUs,
          sourceDurationUs: Math.min(clip.sourceDurationUs, MAX_PRIVACY_SCAN_US),
        });
        const current = state.project.snapshot;
        if (current === null) return { ok: false as const, error: null };
        const { placeFindings } = await import("../timeline/privacy-blurs.js");
        return {
          ok: true as const,
          placed: placeFindings(current, ref, result.findings),
          framesRead: result.framesRead,
        };
      } catch (error) {
        return { ok: false as const, error: toServiceError(error).toStructured() };
      } finally {
        endOperation(operationId);
      }
    },

    async loadBrandKit() {
      try {
        return { ok: true as const, brandKit: await client.getBrandKit() };
      } catch (error) {
        return { ok: false as const, message: toServiceError(error).message };
      }
    },

    async saveBrandKit(brandKit) {
      try {
        await client.saveBrandKit(brandKit);
        return { ok: true as const };
      } catch (error) {
        return { ok: false as const, message: toServiceError(error).message };
      }
    },

    async applyBrandKit(brandKit, parts) {
      const wanted = {
        logo: parts.logo ? (brandKit.logo?.sourceUri ?? null) : null,
        intro: parts.intro ? brandKit.introUri : null,
        outro: parts.outro ? brandKit.outroUri : null,
      };
      const uris = Object.values(wanted).filter((uri): uri is string => uri !== null);
      const assets: { logo?: SourceAssetV1; intro?: SourceAssetV1; outro?: SourceAssetV1 } = {};
      const problems: string[] = [];
      if (uris.length > 0) {
        const unique = [...new Set(uris)];
        const result = await store.importAssets(unique);
        if (result === null)
          return { done: [], problems: ["The brand files could not be imported."] };
        for (const rejected of result.rejected) {
          problems.push(`${rejected.displayName}: ${rejected.message}`);
        }
        for (const part of ["logo", "intro", "outro"] as const) {
          const uri = wanted[part];
          if (uri === null) continue;
          const accepted = result.accepted.find((entry) => entry.index === unique.indexOf(uri));
          if (accepted !== undefined) assets[part] = accepted.asset;
        }
      }
      const snapshot = state.project.snapshot;
      if (snapshot === null) return { done: [], problems };
      // Loaded when used, so opening OpenCut does not wait for it.
      const { buildBrandCommands } = await import("../brand/brand-apply.js");
      const built = buildBrandCommands(snapshot, brandKit, parts, assets, createId);
      for (const command of built.commands) {
        if (!(await store.dispatchCommand(command))) {
          return {
            done: [],
            problems: [...problems, ...built.problems, "An edit failed; the rest was not applied."],
          };
        }
      }
      return { done: built.done, problems: [...problems, ...built.problems] };
    },

    setKeyColorPick(ref) {
      // Picking needs a still frame: the backdrop shows only while paused.
      setState((current) => ({
        ...current,
        keyColorPick: ref,
        preview:
          ref === null || current.preview.status !== "playing"
            ? current.preview
            : { ...current.preview, status: "paused" },
      }));
    },

    setSelection(clips) {
      const snapshot = state.project.snapshot;
      const next = snapshot === null ? [] : pruneSelection([...clips], snapshot);
      // A new selection chooses the Transition places again from the selected Clip.
      setState((current) => ({
        ...current,
        selection: { clips: Object.freeze([...next]) },
        transitionTarget: null,
      }));
    },

    setPlayhead(timeUs) {
      const duration = activeVariant(state.project.snapshot)?.durationUs ?? 0;
      const clamped = Math.min(
        Math.max(0, Math.round(Number.isFinite(timeUs) ? timeUs : 0)),
        duration,
      );
      setState((current) =>
        current.playheadUs === clamped ? current : { ...current, playheadUs: clamped },
      );
    },

    dismissError() {
      setState((current) =>
        current.lastError === null ? current : { ...current, lastError: null },
      );
    },

    async loadRecovery() {
      setState((current) => ({
        ...current,
        recovery: { ...current.recovery, status: "loading", error: null },
      }));
      const operationId = beginOperation("recovery", "Checking for recovered work");
      try {
        const result = await client.getRecovery();
        setState((current) => ({
          ...current,
          recovery: {
            ...current.recovery,
            status: "ready",
            offers: deepFreeze(result.offers),
            error: null,
          },
        }));
      } catch (error) {
        const structured = toServiceError(error).toStructured();
        setState((current) => ({
          ...current,
          recovery: { ...current.recovery, status: "error", error: structured },
        }));
      } finally {
        endOperation(operationId);
      }
    },

    async decideRecovery(projectId, decision) {
      if (state.recovery.decidingProjectId !== null) return false;
      setState((current) => ({
        ...current,
        recovery: {
          ...current.recovery,
          decidingProjectId: projectId,
          error: null,
          announcement: null,
        },
      }));
      const operationId = beginOperation(
        "recovery",
        decision === "accept" ? "Recovering project" : "Dismissing recovery",
      );
      try {
        const result = await client.decideRecovery(projectId, {
          decision,
          idempotencyKey: createId(),
        });
        setState((current) => ({
          ...current,
          recovery: {
            ...current.recovery,
            offers: current.recovery.offers.filter((offer) => offer.projectId !== projectId),
            decidingProjectId: null,
            announcement: result.message,
          },
        }));
        if (result.decision === "accepted") void loadProjects();
        return true;
      } catch (error) {
        const structured = toServiceError(error).toStructured();
        setState((current) => ({
          ...current,
          recovery: { ...current.recovery, decidingProjectId: null, error: structured },
        }));
        return false;
      } finally {
        endOperation(operationId);
      }
    },

    dispose() {
      connection?.stop();
      connection = null;
      sessionGeneration += 1;
      listeners.clear();
    },
  };
  return store;
}
