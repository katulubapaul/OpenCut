import type { SourceAssetV1 } from "@opencut/contracts";
import { describe, expect, it } from "vitest";

import { automaticDerivedMedia, derivedMediaSettings, proxyReasons } from "./derived-media-plan.js";

function video(
  width: number,
  height: number,
  options: { codec?: string; format?: string; frameRate?: number; audio?: boolean } = {},
): SourceAssetV1 {
  return {
    id: "asset-video",
    kind: "video",
    sourceUri: "file:///media/lesson.mp4",
    fingerprint: "sha256:abc",
    probe: {
      format: options.format ?? "mov,mp4,m4a,3gp,3g2,mj2",
      durationUs: 30_000_000,
      sizeBytes: 1_000,
      streams: [
        {
          index: 0,
          kind: "video",
          codec: options.codec ?? "h264",
          durationUs: 30_000_000,
          width,
          height,
          frameRate: options.frameRate ?? 30,
          sampleRate: null,
          channels: null,
        },
        ...(options.audio === false
          ? []
          : [
              {
                index: 1,
                kind: "audio" as const,
                codec: "aac",
                durationUs: 30_000_000,
                width: null,
                height: null,
                frameRate: null,
                sampleRate: 48_000,
                channels: 2,
              },
            ]),
      ],
    },
    proxy: null,
    availability: "available",
  };
}

describe("proxy rule", () => {
  it("requires Proxy Media above 720p, for non-browser codecs, MKV H.264, and above 60 fps", () => {
    expect(proxyReasons(video(1280, 720))).toEqual([]);
    expect(proxyReasons(video(720, 1280))).toEqual([]);
    expect(proxyReasons(video(1920, 1080))).toEqual(["resolution"]);
    expect(proxyReasons(video(1080, 1920))).toEqual(["resolution"]);
    expect(proxyReasons(video(1280, 720, { codec: "hevc" }))).toEqual(["codec"]);
    expect(proxyReasons(video(640, 360, { codec: "vp9", format: "matroska,webm" }))).toEqual([]);
    expect(proxyReasons(video(640, 360, { format: "matroska,webm" }))).toEqual(["container"]);
    expect(proxyReasons(video(1280, 720, { frameRate: 120 }))).toEqual(["frame_rate"]);
  });

  it("fits proxies inside 1280x720 with even dimensions, a 30 fps cap, and the audio stream", () => {
    expect(derivedMediaSettings(video(3840, 2160, { frameRate: 59.94 }), "proxy")).toEqual({
      operation: "proxy",
      width: 1280,
      height: 720,
      maxFrameRate: 30,
      includeAudio: true,
    });
    expect(derivedMediaSettings(video(1080, 1920, { audio: false }), "proxy")).toEqual({
      operation: "proxy",
      width: 720,
      height: 1280,
      maxFrameRate: null,
      includeAudio: false,
    });
    const odd = derivedMediaSettings(video(1281, 721, { codec: "av1" }), "proxy");
    expect(odd?.operation).toBe("proxy");
    if (odd?.operation === "proxy") {
      expect(odd.width % 2 === 0 && odd.height % 2 === 0).toBe(true);
      expect(odd.width <= 1280 && odd.height <= 720).toBe(true);
    }
  });

  it("queues proxy, thumbnail, and waveform automatically only where they apply", () => {
    expect(automaticDerivedMedia(video(1920, 1080)).map((job) => job.operation)).toEqual([
      "proxy",
      "thumbnail",
      "waveform",
    ]);
    expect(automaticDerivedMedia(video(1280, 720, { audio: false })).map((j) => j.operation)).toEqual(
      ["thumbnail"],
    );
    expect(derivedMediaSettings(video(1920, 1080), "thumbnail")).toEqual({
      operation: "thumbnail",
      atUs: 1_000_000,
      width: 320,
      height: 180,
    });
    expect(automaticDerivedMedia({ ...video(1920, 1080), availability: "missing" })).toEqual([]);
    expect(derivedMediaSettings(video(1920, 1080), "transcription")).toBeNull();
  });
});
