import type { MediaJobOperation, SourceAssetV1 } from "@opencut/contracts";
import { SUPPORTED_IMAGE_CODECS } from "@opencut/media-process";
import type { MediaJobSettings } from "@opencut/media-worker";

/*
 * Which derived media OpenCut creates for a Source Asset, and with which settings.
 *
 * Requirement 1.5 ("when a Source Asset requires optimized playback") is decided by
 * `proxyReasons`. A video Source Asset gets Proxy Media automatically after import when
 * its first motion-video stream has any of:
 *
 * - a frame larger than 1280x720 (long side above 1280 or short side above 720);
 * - a codec browsers do not decode reliably: anything except H.264, VP8, and VP9
 *   (HEVC and AV1 are Supported Media but lack dependable browser decoding);
 * - H.264 in a Matroska container (an .mkv file), which browser media elements cannot open;
 * - a frame rate above 60 fps.
 *
 * Proxies are H.264 MP4 that fit inside 1280x720 (720x1280 for vertical sources), keep
 * the aspect ratio with even dimensions, cap the frame rate at 30 fps, and carry the
 * first audio stream as AAC. Final rendering always reads the Source Asset.
 *
 * Every video also gets one thumbnail; every video with audio, and every audio asset,
 * gets a waveform. Audio extraction is never automatic; transcription requests it.
 * Images get no derived media. Rotation metadata is not in the probe, so rotated phone
 * footage is proxied at its stored orientation.
 */

export const PROXY_MAX_LONG_SIDE = 1280;
export const PROXY_MAX_SHORT_SIDE = 720;
export const PROXY_MAX_FRAME_RATE = 30;
export const PROXY_TRIGGER_FRAME_RATE = 60;
export const THUMBNAIL_WIDTH = 320;
export const WAVEFORM_SAMPLE_RATE = 8_000;
/** 100 peaks per second at WAVEFORM_SAMPLE_RATE. */
export const WAVEFORM_SAMPLES_PER_PIXEL = 80;
export const TRANSCRIPTION_SAMPLE_RATE = 16_000;

const BROWSER_VIDEO_CODECS: ReadonlySet<string> = new Set(["h264", "vp8", "vp9"]);
const MATROSKA_FORMAT = "matroska,webm";
const IMAGE_CODECS: ReadonlySet<string> = new Set(SUPPORTED_IMAGE_CODECS.map(({ codec }) => codec));

type Stream = SourceAssetV1["probe"]["streams"][number];

export type ProxyReason = "resolution" | "codec" | "container" | "frame_rate";

function primaryVideo(asset: SourceAssetV1): Stream | undefined {
  return asset.probe.streams.find(
    (stream) =>
      stream.kind === "video" &&
      !IMAGE_CODECS.has(stream.codec) &&
      stream.width !== null &&
      stream.height !== null,
  );
}

function hasAudio(asset: SourceAssetV1): boolean {
  return asset.probe.streams.some((stream) => stream.kind === "audio");
}

function even(value: number): number {
  return Math.max(2, Math.floor(value / 2) * 2);
}

/** Why a video Source Asset requires Proxy Media; empty when it plays well as is. */
export function proxyReasons(asset: SourceAssetV1): ProxyReason[] {
  const video = asset.kind === "video" ? primaryVideo(asset) : undefined;
  if (video === undefined || video.width === null || video.height === null) return [];
  const reasons: ProxyReason[] = [];
  const longSide = Math.max(video.width, video.height);
  const shortSide = Math.min(video.width, video.height);
  if (longSide > PROXY_MAX_LONG_SIDE || shortSide > PROXY_MAX_SHORT_SIDE) {
    reasons.push("resolution");
  }
  if (!BROWSER_VIDEO_CODECS.has(video.codec)) {
    reasons.push("codec");
  } else if (asset.probe.format === MATROSKA_FORMAT && video.codec === "h264") {
    reasons.push("container");
  }
  if (video.frameRate !== null && video.frameRate > PROXY_TRIGGER_FRAME_RATE) {
    reasons.push("frame_rate");
  }
  return reasons;
}

function fitWithin(width: number, height: number, maxWidth: number, maxHeight: number) {
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  return { width: even(width * scale), height: even(height * scale) };
}

/** Settings for `operation` on `asset`, or null when the operation does not apply. */
export function derivedMediaSettings(
  asset: SourceAssetV1,
  operation: MediaJobOperation,
): MediaJobSettings | null {
  const video = asset.kind === "video" ? primaryVideo(asset) : undefined;
  switch (operation) {
    case "proxy": {
      if (video === undefined || video.width === null || video.height === null) return null;
      const landscape = video.width >= video.height;
      const size = fitWithin(
        video.width,
        video.height,
        landscape ? PROXY_MAX_LONG_SIDE : PROXY_MAX_SHORT_SIDE,
        landscape ? PROXY_MAX_SHORT_SIDE : PROXY_MAX_LONG_SIDE,
      );
      return {
        operation,
        ...size,
        maxFrameRate:
          video.frameRate !== null && video.frameRate > PROXY_MAX_FRAME_RATE
            ? PROXY_MAX_FRAME_RATE
            : null,
        includeAudio: hasAudio(asset),
      };
    }
    case "thumbnail": {
      if (video === undefined || video.width === null || video.height === null) return null;
      const width = even(Math.min(THUMBNAIL_WIDTH, video.width));
      return {
        operation,
        atUs: Math.min(1_000_000, Math.floor(asset.probe.durationUs / 10)),
        width,
        height: even((video.height * width) / video.width),
      };
    }
    case "waveform":
      if (asset.kind === "image" || !hasAudio(asset)) return null;
      return {
        operation,
        sampleRate: WAVEFORM_SAMPLE_RATE,
        samplesPerPixel: WAVEFORM_SAMPLES_PER_PIXEL,
      };
    case "audio_extraction":
      if (asset.kind === "image" || !hasAudio(asset)) return null;
      return { operation, sampleRate: TRANSCRIPTION_SAMPLE_RATE, channels: 1 };
    default:
      return null;
  }
}

/** Jobs queued automatically when a Source Asset is imported. */
export function automaticDerivedMedia(asset: SourceAssetV1): MediaJobSettings[] {
  if (asset.availability !== "available") return [];
  const operations: MediaJobOperation[] = [
    ...(proxyReasons(asset).length > 0 ? (["proxy"] as const) : []),
    "thumbnail",
    "waveform",
  ];
  return operations.flatMap((operation) => derivedMediaSettings(asset, operation) ?? []);
}
