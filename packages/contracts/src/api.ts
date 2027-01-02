import { z } from "zod";

import {
  ContractSchemaVersionSchema,
  IdSchema,
  IsoDateTimeSchema,
  JsonValueSchema,
  NonNegativeIntegerSchema,
  ProjectRevisionSchema,
  TimeRangeSchema,
  TimeUsSchema,
} from "./common.js";
import { CommandEnvelopeV1Schema } from "./commands.js";
import {
  EnvNameSchema,
  HeaderNameSchema,
  McpHttpTransportV1Schema,
  McpProjectServerV1Schema,
  McpServerV1Schema,
  McpStdioTransportV1Schema,
} from "./mcp.js";
import { AiDisclosureV1Schema, AiProviderInfoV1Schema, EditPlanV1Schema } from "./plans.js";
import {
  TranscriptionConsentV1Schema,
  TranscriptionProviderInfoV1Schema,
  TranscriptionV1Schema,
} from "./transcripts.js";
import { MediaJobV1Schema, RenderJobV1Schema } from "./jobs.js";
import { ToolCallRecordV1Schema } from "./mcp.js";
import {
  AspectRatioSchema,
  ExportPresetIdSchema,
  SourceAssetV1Schema,
  SourcePointSchema,
} from "./timeline.js";

const versionedRequest = {
  schemaVersion: ContractSchemaVersionSchema,
};

export const CreateProjectRequestV1Schema = z
  .object({
    ...versionedRequest,
    name: z.string().min(1).max(512),
    autosaveInactivityMs: z.number().int().positive().safe(),
  })
  .strict();

/** Most files accepted by one import request. Larger selections are sent in batches. */
export const MAX_IMPORT_SOURCES_PER_REQUEST = 100;

/** Longest freeze frame: as long as a still picture can be (5 s). */
export const MAX_FREEZE_FRAME_US = 5_000_000;
export const MIN_FREEZE_FRAME_US = 100_000;

/**
 * Saves one frame of a video Source Asset as a picture in the Project and imports it,
 * for a freeze frame. `sourceTimeUs` is the time in the video file. Each request saves a
 * new picture, so no Idempotency-Key is used.
 */
export const CaptureFrameRequestV1Schema = z
  .object({
    ...versionedRequest,
    assetId: z.string().min(1).max(256),
    sourceTimeUs: z.number().int().nonnegative().safe(),
  })
  .strict();

export type CaptureFrameRequestV1 = z.infer<typeof CaptureFrameRequestV1Schema>;

/**
 * Makes a copy of a file with cleaner sound, for voices recorded on laptop or classroom
 * microphones: background noise reduced, mains hum removed, and the voice made clearer.
 * A video keeps its picture untouched.
 */
export const CleanAudioRequestV1Schema = z
  .object({
    ...versionedRequest,
    assetId: z.string().min(1).max(256),
    noiseReduction: z.enum(["off", "light", "medium", "strong"]),
    /** Mains hum at 50 Hz (most of the world) or 60 Hz (the Americas and parts of Asia). */
    hum: z.enum(["off", "50", "60"]),
    /** Cuts rumble and boxiness, and lifts the range where speech is understood. */
    voiceClarity: z.boolean(),
  })
  .strict()
  .refine(
    (value) => value.noiseReduction !== "off" || value.hum !== "off" || value.voiceClarity,
    "Choose at least one clean-up.",
  );

export type CleanAudioRequestV1 = z.infer<typeof CleanAudioRequestV1Schema>;

/** Draws each page of a PDF (slides exported from a presentation app) as a picture. */
export const ImportSlidesRequestV1Schema = z
  .object({
    ...versionedRequest,
    /** Absolute local path or file: URI of the PDF. */
    sourceUri: z.string().min(1).max(32_767),
  })
  .strict();

export type ImportSlidesRequestV1 = z.infer<typeof ImportSlidesRequestV1Schema>;

/** Measures how loud part of an audio or video asset is (EBU R128), for levelling. */
export const MeasureLoudnessRequestV1Schema = z
  .object({
    ...versionedRequest,
    assetId: z.string().min(1).max(256),
    sourceStartUs: z.number().int().nonnegative().safe(),
    sourceDurationUs: z.number().int().positive().safe(),
  })
  .strict();

export const LoudnessV1Schema = z
  .object({
    /** Integrated loudness in LUFS, or null when the range is (nearly) silent. */
    integratedLufs: z.number().finite().nullable(),
    /** Loudest true peak in dBTP, or null when silent. */
    truePeakDb: z.number().finite().nullable(),
  })
  .strict();

export type MeasureLoudnessRequestV1 = z.infer<typeof MeasureLoudnessRequestV1Schema>;
export type LoudnessV1 = z.infer<typeof LoudnessV1Schema>;

export const ImportAssetsRequestV1Schema = z
  .object({
    ...versionedRequest,
    /** Absolute local paths or file: URIs. */
    sourceUris: z.array(z.string().min(1).max(32_767)).min(1).max(MAX_IMPORT_SOURCES_PER_REQUEST),
    idempotencyKey: z.string().min(1).max(512),
  })
  .strict();

/** A file registered by an import, or the existing Source Asset for an identical re-import. */
export const ImportedAssetResultV1Schema = z
  .object({
    /** Position of the file in the request's `sourceUris`. */
    index: NonNegativeIntegerSchema,
    /** File name only, never a path. */
    displayName: z.string().min(1),
    status: z.enum(["created", "existing"]),
    asset: SourceAssetV1Schema,
  })
  .strict();

/** A file that was not imported, with a stable code and a plain-language reason. */
export const RejectedAssetResultV1Schema = z
  .object({
    index: NonNegativeIntegerSchema,
    displayName: z.string().min(1),
    code: z.string().min(1),
    message: z.string().min(1),
    /** Redacted diagnostics, such as the tail of FFprobe's error output. */
    details: JsonValueSchema.nullable(),
  })
  .strict();

export const ImportAssetsResponseV1Schema = z
  .object({
    /** Project revision after the import. Unchanged when no new Source Asset was created. */
    revision: ProjectRevisionSchema,
    accepted: z.array(ImportedAssetResultV1Schema),
    rejected: z.array(RejectedAssetResultV1Schema),
  })
  .strict();

/**
 * Response of `GET /api/projects/:projectId/assets/:assetId/media-url`. `url` is a
 * same-origin path that a media element can load without the session token. It reads
 * only this asset's file, supports byte ranges, and stops working at `expiresAt` or when
 * the local service restarts.
 */
export const MediaUrlResponseV1Schema = z
  .object({
    url: z.string().startsWith("/api/media/"),
    expiresAt: IsoDateTimeSchema,
    /** Which file the link serves: the Proxy Media when ready, otherwise the source. */
    source: z.enum(["proxy", "source"]),
    mimeType: z.string().min(1),
  })
  .strict();

/**
 * Response of `GET /api/projects/:projectId/assets/:assetId/thumbnail-url` and
 * `.../waveform-url`: a signed, expiring same-origin link to the asset's generated
 * thumbnail image or waveform peaks (audiowaveform JSON, version 2).
 */
export const DerivedMediaUrlResponseV1Schema = z
  .object({
    url: z.string().startsWith("/api/media/"),
    expiresAt: IsoDateTimeSchema,
  })
  .strict();

/** One entry of a folder listing for the import file picker. */
export const FileEntryV1Schema = z
  .object({
    name: z.string().min(1),
    /** Absolute path, ready to pass to asset import. */
    path: z.string().min(1),
    kind: z.enum(["directory", "file"]),
    /** File size; null for folders. */
    sizeBytes: z.number().int().nonnegative().nullable(),
    modifiedAt: IsoDateTimeSchema.nullable(),
    /** For files: the kind of media the extension suggests, or null when it is not media. */
    media: z.enum(["video", "audio", "image", "slides"]).nullable(),
  })
  .strict();

/**
 * Response of `GET /api/files[?path=...]`. Without a path it lists the folders media may
 * be imported from (`path` and `parent` are null). With a path it lists that folder,
 * which must be inside one of those folders; `parent` is null at the top of one.
 */
export const FileListingResponseV1Schema = z
  .object({
    path: z.string().min(1).nullable(),
    parent: z.string().min(1).nullable(),
    entries: z.array(FileEntryV1Schema),
    /** True when the folder had more entries than are listed. */
    truncated: z.boolean(),
  })
  .strict();

export const ApplyCommandRequestV1Schema = z
  .object({
    ...versionedRequest,
    envelope: CommandEnvelopeV1Schema,
  })
  .strict();

export const HistoryRequestV1Schema = z
  .object({
    ...versionedRequest,
    expectedRevision: ProjectRevisionSchema,
    idempotencyKey: z.string().min(1).max(512),
  })
  .strict();

export const SaveProjectRequestV1Schema = HistoryRequestV1Schema;

/** Accepts or dismisses the crash-recovery offer for one project. */
export const RecoveryDecisionRequestV1Schema = z
  .object({
    ...versionedRequest,
    decision: z.enum(["accept", "dismiss"]),
    idempotencyKey: z.string().min(1).max(512),
  })
  .strict();

/** Body of `POST .../media-jobs/:jobId/cancel` and `POST .../media-jobs/:jobId/retry`. */
export const MediaJobActionRequestV1Schema = z
  .object({
    ...versionedRequest,
    idempotencyKey: z.string().min(1).max(512),
  })
  .strict();

export const MediaJobResponseV1Schema = z.object({ job: MediaJobV1Schema }).strict();

export const MediaJobListResponseV1Schema = z.object({ jobs: z.array(MediaJobV1Schema) }).strict();

/**
 * Body of `POST /api/projects/:projectId/transcriptions`. `assetId` and `ranges` must
 * match the consent record exactly (ranges as normalized by the consent response).
 */
export const CreateTranscriptionRequestV1Schema = z
  .object({
    ...versionedRequest,
    assetId: IdSchema,
    ranges: z.array(TimeRangeSchema),
    language: z.string().min(1),
    consentRecordId: IdSchema,
    idempotencyKey: z.string().min(1).max(512),
  })
  .strict();

/** Body of `POST /api/projects/:projectId/transcription-consents`. */
export const CreateTranscriptionConsentRequestV1Schema = z
  .object({
    ...versionedRequest,
    providerId: IdSchema,
    assetId: IdSchema,
    /** Source-time ranges to transcribe. Empty means the whole asset. */
    ranges: z.array(TimeRangeSchema),
    idempotencyKey: z.string().min(1).max(512),
  })
  .strict();

export const TranscriptionConsentResponseV1Schema = z
  .object({
    consent: TranscriptionConsentV1Schema,
    /**
     * True when no content of this Project has been sent to this provider before, so the
     * editor must show the destination and content categories before continuing.
     */
    firstTransfer: z.boolean(),
  })
  .strict();

export const TranscriptionProvidersResponseV1Schema = z
  .object({ providers: z.array(TranscriptionProviderInfoV1Schema) })
  .strict();

export const TranscriptionResponseV1Schema = z
  .object({ transcription: TranscriptionV1Schema })
  .strict();

export const TranscriptionListResponseV1Schema = z
  .object({ transcriptions: z.array(TranscriptionV1Schema) })
  .strict();

/** Body of `POST /api/projects/:projectId/ai/disclosures`. Nothing is sent. */
export const CreateAiDisclosureRequestV1Schema = z
  .object({
    ...versionedRequest,
    providerId: IdSchema,
    selectedRanges: z.array(TimeRangeSchema),
    idempotencyKey: z.string().min(1).max(512),
  })
  .strict();

export const AiDisclosureResponseV1Schema = z
  .object({ disclosure: AiDisclosureV1Schema, firstTransfer: z.boolean() })
  .strict();

export const AiProvidersResponseV1Schema = z
  .object({ providers: z.array(AiProviderInfoV1Schema) })
  .strict();

/**
 * Body of `POST /api/projects/:projectId/ai/plans`. `selectedRanges` must equal the
 * disclosure's, and `expectedRevision` the current Project revision.
 */
export const CreateEditPlanRequestV1Schema = z
  .object({
    ...versionedRequest,
    request: z.string().min(1).max(2_000),
    expectedRevision: ProjectRevisionSchema,
    selectedRanges: z.array(TimeRangeSchema),
    disclosureRecordId: IdSchema,
    idempotencyKey: z.string().min(1).max(512),
  })
  .strict();

export const EditPlanResponseV1Schema = z.object({ plan: EditPlanV1Schema }).strict();
export const EditPlanListResponseV1Schema = z.object({ plans: z.array(EditPlanV1Schema) }).strict();

export const EditPlanDecisionRequestV1Schema = z
  .object({
    ...versionedRequest,
    decisions: z
      .array(
        z
          .object({
            itemId: IdSchema,
            decision: z.enum(["approved", "rejected"]),
          })
          .strict(),
      )
      .min(1)
      .max(100),
    expectedRevision: ProjectRevisionSchema,
    idempotencyKey: z.string().min(1).max(512),
  })
  .strict();

/** What happened to each decided item. `stale` means it can no longer be applied. */
export const EditPlanDecisionResponseV1Schema = z
  .object({
    plan: EditPlanV1Schema,
    results: z.array(
      z
        .object({
          itemId: IdSchema,
          outcome: z.enum(["applied", "rejected", "stale"]),
          /** Plain-language explanation for `stale`. */
          message: z.string().min(1).nullable(),
        })
        .strict(),
    ),
    /** Project revision after the decisions. */
    revision: ProjectRevisionSchema,
  })
  .strict();

/**
 * Body of `POST /api/mcp/servers`. Credentials are given once, in `secretEnv` or
 * `secretHeaders`, stored in the secret store, and never returned; the stored server
 * keeps only references.
 */
export const CreateMcpServerRequestV1Schema = z
  .object({
    ...versionedRequest,
    name: z.string().trim().min(1).max(120),
    transport: z.discriminatedUnion("type", [
      McpStdioTransportV1Schema.omit({ secretEnv: true }).extend({
        secretEnv: z.record(EnvNameSchema, z.string().min(1).max(8_192)),
      }),
      McpHttpTransportV1Schema.omit({ secretHeaders: true }).extend({
        secretHeaders: z.record(HeaderNameSchema, z.string().min(1).max(8_192)),
      }),
    ]),
    idempotencyKey: z.string().min(1).max(512),
  })
  .strict();

export const McpConsentRequestV1Schema = z
  .object({
    ...versionedRequest,
    decision: z.enum(["grant", "revoke"]),
    idempotencyKey: z.string().min(1).max(512),
  })
  .strict();

export const McpActionRequestV1Schema = z
  .object({ ...versionedRequest, idempotencyKey: z.string().min(1).max(512) })
  .strict();

export const McpServerResponseV1Schema = z.object({ server: McpServerV1Schema }).strict();
export const McpServerListResponseV1Schema = z
  .object({ servers: z.array(McpServerV1Schema) })
  .strict();
export const McpProjectServerResponseV1Schema = z
  .object({ server: McpProjectServerV1Schema })
  .strict();
export const McpProjectServerListResponseV1Schema = z
  .object({ servers: z.array(McpProjectServerV1Schema) })
  .strict();

/**
 * Body of `POST /api/projects/:projectId/mcp/tool-calls`: the AI Editing Agent proposes
 * one Tool Call. OpenCut classifies the risk itself; a proposer cannot declare it.
 */
export const ProposeToolCallRequestV1Schema = z
  .object({
    ...versionedRequest,
    serverId: IdSchema,
    toolName: z.string().min(1).max(128),
    purpose: z.string().trim().min(1).max(500),
    inputs: z.record(z.string(), JsonValueSchema),
    /** Plan items that may be applied only after this call succeeds. */
    planId: IdSchema.nullable(),
    dependentPlanItemIds: z.array(IdSchema).max(500),
    idempotencyKey: z.string().min(1).max(512),
  })
  .strict();

export const ToolCallDecisionRequestV1Schema = z
  .object({
    ...versionedRequest,
    decision: z.enum(["approved", "denied"]),
    idempotencyKey: z.string().min(1).max(512),
  })
  .strict();

export const ToolCallResponseV1Schema = z.object({ toolCall: ToolCallRecordV1Schema }).strict();
export const ToolCallListResponseV1Schema = z
  .object({ toolCalls: z.array(ToolCallRecordV1Schema) })
  .strict();

/**
 * Body of `POST /api/projects/:projectId/reframes`: the Creator designates the subject of
 * a Clip; OpenCut follows it, sets the crop, and flags ranges, as one undoable edit.
 */
export const ReframeClipRequestV1Schema = z
  .object({
    ...versionedRequest,
    variantId: IdSchema,
    clipId: IdSchema,
    subject: SourcePointSchema,
    designatedAtSourceUs: TimeUsSchema,
    expectedRevision: ProjectRevisionSchema,
    idempotencyKey: z.string().min(1).max(512),
  })
  .strict();

export const CreateRenderRequestV1Schema = z
  .object({
    ...versionedRequest,
    projectRevision: ProjectRevisionSchema,
    variantId: IdSchema,
    preset: ExportPresetIdSchema,
    /**
     * File name in the project's export folder, without folders; ".mp4" (".png" for a
     * still) is added when missing. Null picks a name from the project, preset, and
     * revision.
     */
    fileName: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[^/\\\0:*?"<>|]+$/, "Use a file name without folders or special characters.")
      .refine(
        (name) => name !== "." && name !== ".." && !name.startsWith("."),
        "Use a file name that does not start with a dot.",
      )
      .nullable(),
    /**
     * Save only the frame shown at this Timeline time, as a PNG picture of the preset's
     * size, instead of a video. Times past the end save the last frame.
     */
    stillAtUs: TimeUsSchema.nullable().optional(),
    /**
     * False leaves caption Tracks out of the picture, for platforms that show captions from
     * a separate file. Absent or true: captions are burned into the video.
     */
    burnCaptions: z.boolean().optional(),
    /**
     * Export only this part of the version (a chapter, as a short), as a video of its own
     * starting at 0. Absent: the whole version. Not with `stillAtUs`.
     */
    range: TimeRangeSchema.optional(),
    idempotencyKey: z.string().min(1).max(512),
  })
  .strict()
  .refine((body) => body.range === undefined || body.stillAtUs == null, {
    message: "A still is one frame; it has no range.",
    path: ["range"],
  });

/** An Export Preset as shown before rendering (Requirement 8.1). */
export const ExportPresetInfoV1Schema = z
  .object({
    id: ExportPresetIdSchema,
    name: z.string().min(1),
    aspectRatio: AspectRatioSchema,
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    fps: z.number().int().positive(),
    format: z.string().min(1),
    videoCodec: z.string().min(1),
    audioCodec: z.string().min(1),
    summary: z.string().min(1),
  })
  .strict();

export const ExportOptionsResponseV1Schema = z
  .object({
    presets: z.array(ExportPresetInfoV1Schema),
    /** Absolute folder on this computer where exports are written. */
    destinationFolder: z.string().min(1),
  })
  .strict();

/** A short-lived link to a finished export, for playing or downloading it. */
export const RenderFileUrlResponseV1Schema = z
  .object({ url: z.string().min(1), expiresAt: IsoDateTimeSchema, fileName: z.string().min(1) })
  .strict();

/**
 * Default export file name: "<project-slug>-<preset>-r<revision>.mp4", or for a still
 * "<project-slug>-<preset>-r<revision>-frame-<minutes>m<seconds>s<milliseconds>.png",
 * e.g. "fractions-youtube-r4-frame-01m05s200.png" for the frame at 1:05.200.
 */
export function defaultRenderFileName(
  projectName: string,
  preset: string,
  revision: number,
  stillAtUs: number | null = null,
): string {
  const slug =
    projectName
      .normalize("NFKD")
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase()
      .slice(0, 60) || "project";
  const base = `${slug}-${preset}-r${String(revision)}`;
  if (stillAtUs === null) return `${base}.mp4`;
  const ms = Math.floor(stillAtUs / 1_000);
  const minutes = String(Math.floor(ms / 60_000)).padStart(2, "0");
  const seconds = String(Math.floor(ms / 1_000) % 60).padStart(2, "0");
  return `${base}-frame-${minutes}m${seconds}s${String(ms % 1_000).padStart(3, "0")}.png`;
}

export const RenderJobResponseV1Schema = z.object({ render: RenderJobV1Schema }).strict();
export const RenderJobListResponseV1Schema = z
  .object({ renders: z.array(RenderJobV1Schema) })
  .strict();

export type CreateProjectRequestV1 = z.infer<typeof CreateProjectRequestV1Schema>;
export type ImportAssetsRequestV1 = z.infer<typeof ImportAssetsRequestV1Schema>;
export type ImportedAssetResultV1 = z.infer<typeof ImportedAssetResultV1Schema>;
export type RejectedAssetResultV1 = z.infer<typeof RejectedAssetResultV1Schema>;
export type ImportAssetsResponseV1 = z.infer<typeof ImportAssetsResponseV1Schema>;
export type ApplyCommandRequestV1 = z.infer<typeof ApplyCommandRequestV1Schema>;
export type MediaUrlResponseV1 = z.infer<typeof MediaUrlResponseV1Schema>;
export type FileEntryV1 = z.infer<typeof FileEntryV1Schema>;
export type FileListingResponseV1 = z.infer<typeof FileListingResponseV1Schema>;
export type DerivedMediaUrlResponseV1 = z.infer<typeof DerivedMediaUrlResponseV1Schema>;
export type RecoveryDecisionRequestV1 = z.infer<typeof RecoveryDecisionRequestV1Schema>;
export type MediaJobActionRequestV1 = z.infer<typeof MediaJobActionRequestV1Schema>;
export type MediaJobResponseV1 = z.infer<typeof MediaJobResponseV1Schema>;
export type MediaJobListResponseV1 = z.infer<typeof MediaJobListResponseV1Schema>;
export type CreateTranscriptionRequestV1 = z.infer<typeof CreateTranscriptionRequestV1Schema>;
export type CreateTranscriptionConsentRequestV1 = z.infer<
  typeof CreateTranscriptionConsentRequestV1Schema
>;
export type TranscriptionConsentResponseV1 = z.infer<typeof TranscriptionConsentResponseV1Schema>;
export type EditPlanDecisionRequestV1 = z.infer<typeof EditPlanDecisionRequestV1Schema>;
export type EditPlanDecisionResponseV1 = z.infer<typeof EditPlanDecisionResponseV1Schema>;
export type CreateEditPlanRequestV1 = z.infer<typeof CreateEditPlanRequestV1Schema>;
export type CreateAiDisclosureRequestV1 = z.infer<typeof CreateAiDisclosureRequestV1Schema>;
export type AiDisclosureResponseV1 = z.infer<typeof AiDisclosureResponseV1Schema>;
export type CreateMcpServerRequestV1 = z.infer<typeof CreateMcpServerRequestV1Schema>;
export type McpConsentRequestV1 = z.infer<typeof McpConsentRequestV1Schema>;
export type ProposeToolCallRequestV1 = z.infer<typeof ProposeToolCallRequestV1Schema>;
export type ToolCallDecisionRequestV1 = z.infer<typeof ToolCallDecisionRequestV1Schema>;
export type ToolCallResponseV1 = z.infer<typeof ToolCallResponseV1Schema>;
export type ToolCallListResponseV1 = z.infer<typeof ToolCallListResponseV1Schema>;
export type ReframeClipRequestV1 = z.infer<typeof ReframeClipRequestV1Schema>;
export type CreateRenderRequestV1 = z.infer<typeof CreateRenderRequestV1Schema>;
export type ExportPresetInfoV1 = z.infer<typeof ExportPresetInfoV1Schema>;
export type ExportOptionsResponseV1 = z.infer<typeof ExportOptionsResponseV1Schema>;
export type RenderFileUrlResponseV1 = z.infer<typeof RenderFileUrlResponseV1Schema>;
export type RenderJobResponseV1 = z.infer<typeof RenderJobResponseV1Schema>;
export type RenderJobListResponseV1 = z.infer<typeof RenderJobListResponseV1Schema>;

/*
 * A brand kit: the look a teacher or school gives every lesson. It is kept by the Local
 * Service for this computer, not in a Project, and applied to a Project on request.
 * Files are paths in the import folders, imported when the kit is applied.
 */
const HexColorSchema = z.string().regex(/^#[0-9a-fA-F]{6}$/);

export const BRAND_LOGO_CORNERS = ["top_left", "top_right", "bottom_left", "bottom_right"] as const;

export const BrandKitV1Schema = z
  .object({
    name: z.string().trim().min(1).max(80),
    colors: z
      .object({
        /** Titles and other text. */
        text: HexColorSchema,
        /** Boxes behind text, and highlights. */
        accent: HexColorSchema,
      })
      .strict(),
    /** Bundled Font ids for titles and for other text. */
    headingFontId: z.string().min(1).max(64),
    bodyFontId: z.string().min(1).max(64),
    logo: z
      .object({
        sourceUri: z.string().min(1).max(32_767),
        corner: z.enum(BRAND_LOGO_CORNERS),
        /** Width as a percentage of the picture's width. */
        sizePercent: z.number().min(3).max(40),
        opacity: z.number().min(0.1).max(1),
      })
      .strict()
      .nullable(),
    /** A video or picture played before the lesson, and one after it. */
    introUri: z.string().min(1).max(32_767).nullable(),
    outroUri: z.string().min(1).max(32_767).nullable(),
  })
  .strict();

export type BrandKitV1 = z.infer<typeof BrandKitV1Schema>;

export const BrandKitResponseV1Schema = z
  .object({ brandKit: BrandKitV1Schema.nullable() })
  .strict();

export const SaveBrandKitRequestV1Schema = z
  .object({ ...versionedRequest, brandKit: BrandKitV1Schema.nullable() })
  .strict();

export type SaveBrandKitRequestV1 = z.infer<typeof SaveBrandKitRequestV1Schema>;

/*
 * Finding private information on screen: the Local Service reads the text in a video's
 * frames (OCR, on this computer) and reports what looks private, so the editor can blur
 * it. Times are in the asset's source time; regions are fractions of its frame.
 */
export const PRIVACY_KINDS = ["email", "api_key", "password", "card_number", "phone"] as const;
export type PrivacyKind = (typeof PRIVACY_KINDS)[number];

/** Longest stretch of a video scanned in one request. */
export const MAX_PRIVACY_SCAN_US = 30 * 60 * 1_000_000;

export const PrivacyScanRequestV1Schema = z
  .object({
    ...versionedRequest,
    assetId: z.string().min(1).max(256),
    sourceStartUs: z.number().int().nonnegative(),
    sourceDurationUs: z.number().int().positive().max(MAX_PRIVACY_SCAN_US),
  })
  .strict();

export type PrivacyScanRequestV1 = z.infer<typeof PrivacyScanRequestV1Schema>;

export const PrivacyFindingV1Schema = z
  .object({
    kind: z.enum(PRIVACY_KINDS),
    /** The text with most of it hidden, such as "sk-p…tUv", to recognise it by. */
    preview: z.string().max(80),
    startUs: z.number().int().nonnegative(),
    endUs: z.number().int().positive(),
    region: z
      .object({
        x: z.number().min(0).max(1),
        y: z.number().min(0).max(1),
        width: z.number().min(0).max(1),
        height: z.number().min(0).max(1),
      })
      .strict(),
  })
  .strict();

export type PrivacyFindingV1 = z.infer<typeof PrivacyFindingV1Schema>;

export const PrivacyScanResponseV1Schema = z
  .object({
    findings: z.array(PrivacyFindingV1Schema),
    /** Frames read: one per second where the picture changed. */
    framesRead: z.number().int().nonnegative(),
  })
  .strict();

export type PrivacyScanResponseV1 = z.infer<typeof PrivacyScanResponseV1Schema>;

/** Makes a picture of a maths equation from LaTeX, in the Project, and imports it. */
export const RenderEquationRequestV1Schema = z
  .object({
    ...versionedRequest,
    latex: z.string().trim().min(1).max(2_000),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  })
  .strict();

export type RenderEquationRequestV1 = z.infer<typeof RenderEquationRequestV1Schema>;
