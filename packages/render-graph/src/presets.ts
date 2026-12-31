import type {
  ExportPresetId as ContractExportPresetId,
  TimelineVariantV1,
} from "@opencut/contracts";

/*
 * YouTube (1080p and 4K), TikTok, and Instagram feed MP4 Export Presets (Requirements 8.1,
 * 8.7, 8.8). Instagram feed posts are 1080 x 1080 (1:1) or 1080 x 1350 (4:5).
 *
 * Both use H.264 (High profile, yuv420p) and AAC-LC stereo at 48 kHz in an MP4 with the
 * index at the front ("faststart"), which both platforms accept and recommend. YouTube is
 * 1920x1080 (16:9); TikTok is 1080x1920 (9:16). 30 frames per second suits lecture and
 * screen recordings and keeps files small. YouTube 4K is 3840x2160 with a higher bitrate
 * limit; the Timeline is laid out on the same 1920x1080 canvas and scaled up.
 */

export type ExportPresetId = ContractExportPresetId;

export interface ExportPreset {
  readonly id: ExportPresetId;
  readonly name: string;
  readonly aspectRatio: TimelineVariantV1["aspectRatio"];
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly container: "mp4";
  readonly video: {
    readonly encoder: "libx264";
    readonly profile: "high";
    readonly pixelFormat: "yuv420p";
    /** Constant rate factor; lower is higher quality. */
    readonly crf: number;
    readonly speed: "medium" | "fast" | "veryfast" | "ultrafast";
    readonly maxBitrateKbps: number;
  };
  readonly audio: {
    readonly encoder: "aac";
    readonly sampleRate: 48_000;
    readonly channels: 2;
    readonly bitrateKbps: number;
  };
  /** Shown to the Creator before rendering. */
  readonly summary: string;
}

const shared = {
  fps: 30,
  container: "mp4",
  video: {
    encoder: "libx264",
    profile: "high",
    pixelFormat: "yuv420p",
    crf: 20,
    speed: "medium",
    maxBitrateKbps: 12_000,
  },
  audio: { encoder: "aac", sampleRate: 48_000, channels: 2, bitrateKbps: 192 },
} as const;

export const EXPORT_PRESETS: Readonly<Record<ExportPresetId, ExportPreset>> = {
  youtube: {
    ...shared,
    id: "youtube",
    name: "YouTube",
    aspectRatio: "16:9",
    width: 1920,
    height: 1080,
    summary: "Horizontal 16:9, 1920 x 1080, 30 fps, MP4 (H.264 video, AAC audio)",
  },
  youtube_4k: {
    ...shared,
    video: { ...shared.video, maxBitrateKbps: 45_000 },
    id: "youtube_4k",
    name: "YouTube 4K",
    aspectRatio: "16:9",
    width: 3840,
    height: 2160,
    summary:
      "Horizontal 16:9, 3840 x 2160 (4K), 30 fps, MP4 (H.264 video, AAC audio). Takes about four times as long as 1080p.",
  },
  tiktok: {
    ...shared,
    id: "tiktok",
    name: "TikTok",
    aspectRatio: "9:16",
    width: 1080,
    height: 1920,
    summary: "Vertical 9:16, 1080 x 1920, 30 fps, MP4 (H.264 video, AAC audio)",
  },
  instagram_square: {
    ...shared,
    id: "instagram_square",
    name: "Instagram square",
    aspectRatio: "1:1",
    width: 1080,
    height: 1080,
    summary: "Square 1:1, 1080 x 1080, 30 fps, MP4 (H.264 video, AAC audio)",
  },
  instagram_portrait: {
    ...shared,
    id: "instagram_portrait",
    name: "Instagram portrait",
    aspectRatio: "4:5",
    width: 1080,
    height: 1350,
    summary: "Portrait 4:5, 1080 x 1350, 30 fps, MP4 (H.264 video, AAC audio)",
  },
};

export const SUPPORTED_VIDEO_ENCODERS: ReadonlySet<string> = new Set(["libx264"]);
export const SUPPORTED_AUDIO_ENCODERS: ReadonlySet<string> = new Set(["aac"]);
export const SUPPORTED_FPS: ReadonlySet<number> = new Set([24, 25, 30, 50, 60]);
export const MAX_DIMENSION = 4_096;
