import { MediaProbeSchema } from "@opencut/contracts";
import { describe, expect, it } from "vitest";

import { MEDIA_PROCESS_ERROR_CODES } from "./errors.js";
import { parseFfprobeJson, parseFrameRate, parseSecondsToMicroseconds } from "./ffprobe-parser.js";

describe("parseSecondsToMicroseconds", () => {
  it("converts decimal seconds to integer microseconds without float drift", () => {
    expect(parseSecondsToMicroseconds("0.250000")).toBe(250_000);
    expect(parseSecondsToMicroseconds("12.3456789")).toBe(12_345_679);
    expect(parseSecondsToMicroseconds("7")).toBe(7_000_000);
    expect(parseSecondsToMicroseconds("N/A")).toBeNull();
    expect(parseSecondsToMicroseconds("-1.0")).toBeNull();
    expect(parseSecondsToMicroseconds(undefined)).toBeNull();
  });
});

describe("parseFrameRate", () => {
  it("parses rationals and rejects zero denominators", () => {
    expect(parseFrameRate("30000/1001")).toBeCloseTo(29.97, 2);
    expect(parseFrameRate("25/1")).toBe(25);
    expect(parseFrameRate("0/0")).toBeNull();
    expect(parseFrameRate("abc")).toBeNull();
  });
});

describe("parseFfprobeJson", () => {
  it("maps video and audio streams into the contracts MediaProbe shape", () => {
    const probe = parseFfprobeJson(
      JSON.stringify({
        streams: [
          {
            index: 0,
            codec_name: "h264",
            codec_type: "video",
            width: 1920,
            height: 1080,
            avg_frame_rate: "0/0",
            r_frame_rate: "30/1",
            duration: "10.000000",
            sample_rate: "48000",
          },
          {
            index: 1,
            codec_name: "aac",
            codec_type: "audio",
            sample_rate: "48000",
            channels: 2,
            duration: "9.980000",
            width: 5,
          },
          { index: 2, codec_type: "attachment" },
        ],
        format: { format_name: "mov,mp4,m4a,3gp,3g2,mj2", duration: "10.010000", size: "12345" },
      }),
      99,
    );

    expect(MediaProbeSchema.parse(probe)).toEqual(probe);
    expect(probe).toEqual({
      format: "mov,mp4,m4a,3gp,3g2,mj2",
      durationUs: 10_010_000,
      sizeBytes: 12_345,
      streams: [
        {
          index: 0,
          kind: "video",
          codec: "h264",
          durationUs: 10_000_000,
          width: 1920,
          height: 1080,
          frameRate: 30,
          sampleRate: null,
          channels: null,
        },
        {
          index: 1,
          kind: "audio",
          codec: "aac",
          durationUs: 9_980_000,
          width: null,
          height: null,
          frameRate: null,
          sampleRate: 48_000,
          channels: 2,
        },
        {
          index: 2,
          kind: "data",
          codec: "unknown",
          durationUs: null,
          width: null,
          height: null,
          frameRate: null,
          sampleRate: null,
          channels: null,
        },
      ],
    });
  });

  it("falls back to stream duration and file size when format fields are missing", () => {
    const probe = parseFfprobeJson(
      JSON.stringify({
        streams: [{ index: 0, codec_type: "video", codec_name: "png", width: 9, height: 16 }],
        format: { duration: "N/A" },
      }),
      321,
    );
    expect(probe).toMatchObject({ format: "unknown", durationUs: 0, sizeBytes: 321 });
  });

  it("treats a probe without streams as unsupported and malformed JSON as invalid output", () => {
    expect(() => parseFfprobeJson(JSON.stringify({ streams: [], format: {} }), 0)).toThrow(
      expect.objectContaining({ code: MEDIA_PROCESS_ERROR_CODES.unsupportedInput }),
    );
    expect(() => parseFfprobeJson("{not json", 0)).toThrow(
      expect.objectContaining({ code: MEDIA_PROCESS_ERROR_CODES.invalidProbeOutput }),
    );
    expect(() => parseFfprobeJson("[]", 0)).toThrow(
      expect.objectContaining({ code: MEDIA_PROCESS_ERROR_CODES.invalidProbeOutput }),
    );
  });
});
