import { MEDIA_PROCESS_ERROR_CODES, MediaProcessError } from "./errors.js";
import type { MediaProbe, MediaProbeStream } from "./ffprobe-parser.js";

/** Source Asset kinds OpenCut can decode. Documents are not Supported Media. */
export type SupportedMediaKind = "video" | "audio" | "image";

export interface SupportedContainer {
  /** The exact FFprobe demuxer name reported in `format.format_name`. */
  readonly formatName: string;
  /** Name shown to the Creator. */
  readonly label: string;
  readonly kinds: readonly SupportedMediaKind[];
}

export interface SupportedCodec {
  /** FFprobe `codec_name`. */
  readonly codec: string;
  readonly label: string;
}

/**
 * The Supported Media list for the MVP. Containers are matched on the exact FFprobe
 * demuxer name, so a file is accepted for what it contains rather than its extension.
 */
export const SUPPORTED_CONTAINERS: readonly SupportedContainer[] = Object.freeze([
  { formatName: "mov,mp4,m4a,3gp,3g2,mj2", label: "MP4/MOV/M4A", kinds: ["video", "audio"] },
  { formatName: "matroska,webm", label: "WebM/MKV", kinds: ["video", "audio"] },
  { formatName: "wav", label: "WAV", kinds: ["audio"] },
  { formatName: "mp3", label: "MP3", kinds: ["audio"] },
  { formatName: "aac", label: "AAC", kinds: ["audio"] },
  { formatName: "flac", label: "FLAC", kinds: ["audio"] },
  { formatName: "ogg", label: "Ogg", kinds: ["audio"] },
  { formatName: "png_pipe", label: "PNG", kinds: ["image"] },
  { formatName: "jpeg_pipe", label: "JPEG", kinds: ["image"] },
  { formatName: "webp_pipe", label: "WebP", kinds: ["image"] },
  { formatName: "ppm_pipe", label: "PPM", kinds: ["image"] },
  // Older FFprobe builds open single PNG and JPEG files with the image2 demuxer.
  { formatName: "image2", label: "PNG/JPEG", kinds: ["image"] },
]);

export const SUPPORTED_VIDEO_CODECS: readonly SupportedCodec[] = Object.freeze([
  { codec: "h264", label: "H.264" },
  { codec: "hevc", label: "HEVC (H.265)" },
  { codec: "vp8", label: "VP8" },
  { codec: "vp9", label: "VP9" },
  { codec: "av1", label: "AV1" },
]);

export const SUPPORTED_AUDIO_CODECS: readonly SupportedCodec[] = Object.freeze([
  { codec: "aac", label: "AAC" },
  { codec: "mp3", label: "MP3" },
  { codec: "opus", label: "Opus" },
  { codec: "vorbis", label: "Vorbis" },
  { codec: "flac", label: "FLAC" },
  { codec: "pcm_s16le", label: "16-bit PCM" },
  { codec: "pcm_s24le", label: "24-bit PCM" },
  { codec: "pcm_s32le", label: "32-bit PCM" },
  { codec: "pcm_f32le", label: "32-bit float PCM" },
]);

export const SUPPORTED_IMAGE_CODECS: readonly SupportedCodec[] = Object.freeze([
  { codec: "png", label: "PNG" },
  { codec: "mjpeg", label: "JPEG" },
  { codec: "webp", label: "WebP" },
  { codec: "ppm", label: "PPM" },
]);

/**
 * Still images have no intrinsic duration. OpenCut records this nominal source duration
 * so a still can back a Clip; it matches the image fixtures in @opencut/test-fixtures.
 */
export const STILL_IMAGE_DURATION_US = 5_000_000;

export interface ClassifiedMedia {
  readonly kind: SupportedMediaKind;
  /** The probe as recorded on the Source Asset. Only still-image durations are normalized. */
  readonly probe: MediaProbe;
}

const codecSet = (codecs: readonly SupportedCodec[]): ReadonlySet<string> =>
  new Set(codecs.map(({ codec }) => codec));
const VIDEO_CODECS = codecSet(SUPPORTED_VIDEO_CODECS);
const AUDIO_CODECS = codecSet(SUPPORTED_AUDIO_CODECS);
const IMAGE_CODECS = codecSet(SUPPORTED_IMAGE_CODECS);

const labels = (items: readonly { label: string }[]): string =>
  [...new Set(items.map(({ label }) => label))].join(", ");

/** FFprobe output is untrusted; keep names short and printable before quoting them. */
function displayToken(value: string): string {
  const printable = value.replace(/[^\x20-\x7E]/g, "").trim();
  const short = printable.length > 48 ? `${printable.slice(0, 48)}...` : printable;
  return short.length > 0 ? short : "unknown";
}

function unsupportedFormat(probe: MediaProbe): MediaProcessError {
  return new MediaProcessError(
    MEDIA_PROCESS_ERROR_CODES.unsupportedFormat,
    `The file format "${displayToken(probe.format)}" is not supported. Supported formats: ${labels(SUPPORTED_CONTAINERS)}.`,
  );
}

function unsupportedCodec(
  kind: "video" | "audio" | "image",
  codec: string,
  supported: readonly SupportedCodec[],
): MediaProcessError {
  return new MediaProcessError(
    MEDIA_PROCESS_ERROR_CODES.unsupportedCodec,
    `The ${kind} codec "${displayToken(codec)}" is not supported. Supported ${kind} codecs: ${labels(supported)}.`,
  );
}

function unreadable(message: string): MediaProcessError {
  return new MediaProcessError(MEDIA_PROCESS_ERROR_CODES.unsupportedInput, message);
}

function hasDimensions(stream: MediaProbeStream): boolean {
  return stream.width !== null && stream.height !== null;
}

function assertCodecs(
  kind: "video" | "audio",
  streams: readonly MediaProbeStream[],
  supported: ReadonlySet<string>,
  list: readonly SupportedCodec[],
): void {
  const rejected = streams.find((stream) => !supported.has(stream.codec));
  if (rejected !== undefined) {
    throw unsupportedCodec(kind, rejected.codec, list);
  }
}

function classifyImage(probe: MediaProbe, video: readonly MediaProbeStream[]): ClassifiedMedia {
  const [picture] = video;
  if (picture === undefined || video.length !== 1) {
    throw unreadable("The image file must contain exactly one picture.");
  }
  if (!IMAGE_CODECS.has(picture.codec)) {
    throw unsupportedCodec("image", picture.codec, SUPPORTED_IMAGE_CODECS);
  }
  if (!hasDimensions(picture)) {
    throw unreadable("The image has no readable width and height. It may be corrupt.");
  }
  return { kind: "image", probe: { ...probe, durationUs: STILL_IMAGE_DURATION_US } };
}

/**
 * Validates a probe against the Supported Media list and decides the Source Asset kind.
 * Throws a MediaProcessError whose message names the unsupported format or codec.
 *
 * In video and audio containers, a picture stream (PNG, JPEG, WebP) next to an audio
 * stream is treated as embedded cover art, so an MP3 or M4A with artwork is audio.
 * Subtitle and data streams are ignored. Every remaining audio and video stream must use
 * a supported codec, because Preview and rendering decode all of them.
 */
export function classifySupportedMedia(probe: MediaProbe): ClassifiedMedia {
  const container = SUPPORTED_CONTAINERS.find(({ formatName }) => formatName === probe.format);
  if (container === undefined) {
    throw unsupportedFormat(probe);
  }

  const video = probe.streams.filter((stream) => stream.kind === "video");
  const audio = probe.streams.filter((stream) => stream.kind === "audio");

  if (container.kinds.includes("image")) {
    return classifyImage(probe, video);
  }

  const motionVideo =
    audio.length > 0 ? video.filter((stream) => !IMAGE_CODECS.has(stream.codec)) : video;

  let kind: SupportedMediaKind;
  if (motionVideo.length > 0) {
    if (!container.kinds.includes("video")) {
      throw unsupportedFormat(probe);
    }
    assertCodecs("video", motionVideo, VIDEO_CODECS, SUPPORTED_VIDEO_CODECS);
    if (!motionVideo.every(hasDimensions)) {
      throw unreadable("The video has no readable width and height. It may be corrupt.");
    }
    kind = "video";
  } else if (audio.length > 0) {
    kind = "audio";
  } else {
    throw unreadable("The file contains no audio or video streams OpenCut can decode.");
  }

  assertCodecs("audio", audio, AUDIO_CODECS, SUPPORTED_AUDIO_CODECS);
  if (probe.durationUs <= 0) {
    throw unreadable("The file has no measurable duration. It may be corrupt or incomplete.");
  }
  return { kind, probe };
}
