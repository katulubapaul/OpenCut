import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { MEDIA_PROCESS_ERROR_CODES, MediaProcessError } from "./errors.js";
import type { MediaProbe, MediaProbeStream } from "./ffprobe-parser.js";
import {
  classifySupportedMedia,
  STILL_IMAGE_DURATION_US,
  SUPPORTED_AUDIO_CODECS,
  SUPPORTED_CONTAINERS,
} from "./supported-media.js";

function stream(overrides: Partial<MediaProbeStream>): MediaProbeStream {
  return {
    index: 0,
    kind: "audio",
    codec: "aac",
    durationUs: 1_000_000,
    width: null,
    height: null,
    frameRate: null,
    sampleRate: 48_000,
    channels: 2,
    ...overrides,
  };
}

const h264 = stream({
  index: 0,
  kind: "video",
  codec: "h264",
  width: 1920,
  height: 1080,
  frameRate: 30,
  sampleRate: null,
  channels: null,
});

function probe(format: string, streams: MediaProbeStream[], durationUs = 1_000_000): MediaProbe {
  return { format, durationUs, sizeBytes: 1_024, streams };
}

function rejectionOf(input: MediaProbe): MediaProcessError {
  try {
    classifySupportedMedia(input);
  } catch (error) {
    if (error instanceof MediaProcessError) return error;
    throw error;
  }
  throw new Error("Expected the probe to be rejected.");
}

describe("classifySupportedMedia", () => {
  it("classifies MP4 with H.264 and AAC as video and keeps the probe unchanged", () => {
    const input = probe("mov,mp4,m4a,3gp,3g2,mj2", [h264, stream({ index: 1 })]);
    expect(classifySupportedMedia(input)).toEqual({ kind: "video", probe: input });
  });

  it("classifies WAV as audio and treats MP3 cover art as audio", () => {
    expect(classifySupportedMedia(probe("wav", [stream({ codec: "pcm_s16le" })])).kind).toBe(
      "audio",
    );
    const coverArt = stream({
      index: 1,
      kind: "video",
      codec: "mjpeg",
      width: 600,
      height: 600,
      sampleRate: null,
      channels: null,
    });
    expect(classifySupportedMedia(probe("mp3", [stream({ codec: "mp3" }), coverArt])).kind).toBe(
      "audio",
    );
  });

  it("classifies a single picture as an image with the nominal still duration", () => {
    const picture = stream({
      kind: "video",
      codec: "png",
      width: 160,
      height: 90,
      durationUs: null,
      sampleRate: null,
      channels: null,
    });
    const result = classifySupportedMedia(probe("png_pipe", [picture], 0));
    expect(result.kind).toBe("image");
    expect(result.probe.durationUs).toBe(STILL_IMAGE_DURATION_US);
  });

  it("names the unsupported container format", () => {
    const error = rejectionOf(probe("avi", [h264]));
    expect(error.code).toBe(MEDIA_PROCESS_ERROR_CODES.unsupportedFormat);
    expect(error.message).toContain('"avi"');
    expect(error.message).toContain("MP4/MOV/M4A");
  });

  it("names the unsupported video and audio codecs", () => {
    const mpeg2 = rejectionOf(probe("mov,mp4,m4a,3gp,3g2,mj2", [{ ...h264, codec: "mpeg2video" }]));
    expect(mpeg2.code).toBe(MEDIA_PROCESS_ERROR_CODES.unsupportedCodec);
    expect(mpeg2.message).toMatch(/video codec "mpeg2video" is not supported.*H\.264/);

    const ac3 = rejectionOf(probe("matroska,webm", [h264, stream({ index: 1, codec: "ac3" })]));
    expect(ac3.code).toBe(MEDIA_PROCESS_ERROR_CODES.unsupportedCodec);
    expect(ac3.message).toContain('audio codec "ac3"');
  });

  it("rejects media without a measurable duration or without decodable streams", () => {
    expect(rejectionOf(probe("wav", [stream({ codec: "pcm_s16le" })], 0)).code).toBe(
      MEDIA_PROCESS_ERROR_CODES.unsupportedInput,
    );
    expect(
      rejectionOf(probe("mov,mp4,m4a,3gp,3g2,mj2", [stream({ kind: "data", codec: "bin_data" })]))
        .code,
    ).toBe(MEDIA_PROCESS_ERROR_CODES.unsupportedInput);
  });

  it("removes control characters from untrusted names before quoting them", () => {
    const error = rejectionOf(probe("evil\u001b[31m\nformat", [h264]));
    expect(error.message).toContain('"evil[31mformat"');
  });
});

describe("classifySupportedMedia properties", () => {
  const supportedFormats = new Set(SUPPORTED_CONTAINERS.map(({ formatName }) => formatName));

  it("rejects every format outside the Supported Media list and names it", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^[a-z0-9_,]{1,24}$/).filter((format) => !supportedFormats.has(format)),
        (format) => {
          const error = rejectionOf(probe(format, [h264]));
          expect(error.code).toBe(MEDIA_PROCESS_ERROR_CODES.unsupportedFormat);
          expect(error.message).toContain(`"${format}"`);
        },
      ),
      { numRuns: 200 },
    );
  });

  it("accepts every supported audio codec in every audio container without changing the probe", () => {
    const audioContainers = SUPPORTED_CONTAINERS.filter(({ kinds }) => kinds.includes("audio"));
    fc.assert(
      fc.property(
        fc.constantFrom(...audioContainers.map(({ formatName }) => formatName)),
        fc.constantFrom(...SUPPORTED_AUDIO_CODECS.map(({ codec }) => codec)),
        fc.integer({ min: 1, max: 10 * 60 * 60 * 1_000_000 }),
        (format, codec, durationUs) => {
          const input = probe(format, [stream({ codec })], durationUs);
          expect(classifySupportedMedia(input)).toEqual({ kind: "audio", probe: input });
        },
      ),
      { numRuns: 200 },
    );
  });
});
