/*
 * Capability detection. WebCodecs decoding needs VideoDecoder, EncodedVideoChunk, and
 * VideoFrame, plus a Worker and OffscreenCanvas so decoding stays off the main thread.
 * Without them, Preview falls back to browser media elements on the main thread.
 */

export type DecodePath = "webcodecs" | "media-element";

export interface PreviewCapabilities {
  readonly webCodecs: boolean;
  readonly worker: boolean;
  readonly offscreenCanvas: boolean;
  readonly webAudio: boolean;
  readonly mediaElements: boolean;
}

type GlobalLike = Partial<Record<string, unknown>>;

function isFunction(value: unknown): boolean {
  return typeof value === "function";
}

export function detectPreviewCapabilities(
  scope: GlobalLike = globalThis as unknown as GlobalLike,
): PreviewCapabilities {
  return {
    webCodecs:
      isFunction(scope["VideoDecoder"]) &&
      isFunction(scope["EncodedVideoChunk"]) &&
      isFunction(scope["VideoFrame"]),
    worker: isFunction(scope["Worker"]),
    offscreenCanvas: isFunction(scope["OffscreenCanvas"]),
    webAudio: isFunction(scope["AudioContext"]),
    mediaElements: isFunction(scope["HTMLVideoElement"]),
  };
}

/**
 * The decode path to use. `preferWebCodecs: false` forces the fallback, for example when
 * no demuxer is available for the asset's container.
 */
export function chooseDecodePath(
  capabilities: PreviewCapabilities,
  options: { readonly preferWebCodecs?: boolean } = {},
): DecodePath | null {
  if (
    options.preferWebCodecs !== false &&
    capabilities.webCodecs &&
    capabilities.worker &&
    capabilities.offscreenCanvas
  ) {
    return "webcodecs";
  }
  return capabilities.mediaElements ? "media-element" : null;
}
