import { createEmptyTranscriptV1, type TimeRange, type TranscriptV1 } from "@opencut/contracts";
import { describe, expect, it } from "vitest";

import { FakeTranscriptionProvider } from "./fake-provider.js";
import { normalizeProviderResult } from "./normalize.js";
import {
  TRANSCRIPTION_ERROR_CODES,
  TranscriptionError,
  type TranscriptionAudioChunk,
} from "./provider.js";
import { chunkRanges, normalizeRanges, rangesEqual, subtractRanges } from "./ranges.js";
import { runTranscription, type ChunkUpdate } from "./run.js";
import { parseWavHeader, sampleByteRange, wrapPcm16 } from "./wav.js";

const SAMPLE_RATE = 16_000;

/** A WAV chunk of silence for `range`. */
function chunkFor(range: TimeRange): TranscriptionAudioChunk {
  const frames = Math.round(((range.endUs - range.startUs) * SAMPLE_RATE) / 1_000_000);
  return {
    range,
    mimeType: "audio/wav",
    sampleRate: SAMPLE_RATE,
    channels: 1,
    bytes: wrapPcm16(new Uint8Array(frames * 2), SAMPLE_RATE, 1),
  };
}

function base(): TranscriptV1 {
  return createEmptyTranscriptV1("transcript-1", "asset-1", "en");
}

describe("ranges", () => {
  it("normalizes, chunks, compares, and subtracts", () => {
    expect(
      normalizeRanges(
        [
          { startUs: 5, endUs: 9 },
          { startUs: 0, endUs: 3 },
          { startUs: 3, endUs: 4 },
          { startUs: 8, endUs: 50 },
          { startUs: 60, endUs: 70 },
        ],
        20,
      ),
    ).toEqual([
      { startUs: 0, endUs: 4 },
      { startUs: 5, endUs: 20 },
    ]);
    expect(chunkRanges([{ startUs: 0, endUs: 25 }], 10)).toEqual([
      { startUs: 0, endUs: 10 },
      { startUs: 10, endUs: 20 },
      { startUs: 20, endUs: 25 },
    ]);
    expect(rangesEqual([{ startUs: 0, endUs: 1 }], [{ startUs: 0, endUs: 1 }])).toBe(true);
    expect(rangesEqual([{ startUs: 0, endUs: 1 }], [{ startUs: 0, endUs: 2 }])).toBe(false);
    expect(subtractRanges([{ startUs: 0, endUs: 10 }], [{ startUs: 3, endUs: 5 }])).toEqual([
      { startUs: 0, endUs: 3 },
      { startUs: 5, endUs: 10 },
    ]);
    expect(() => chunkRanges([], 0)).toThrow(RangeError);
  });
});

describe("normalizeProviderResult", () => {
  const chunk = { startUs: 30_000_000, endUs: 60_000_000 };

  it("moves provider times onto source time in whole microseconds", () => {
    const segments = normalizeProviderResult(
      {
        segments: [
          {
            text: "  Halves\tand  quarters ",
            start: 1,
            end: 2.5,
            words: [
              { text: "Halves", start: 1.0000004, end: 1.4, confidence: 0.9 },
              { text: "and", start: 1.5, end: 1.7 },
              { text: "quarters", start: 1.8, end: 2.5, confidence: null },
            ],
          },
        ],
        model: "ignored",
      },
      chunk,
      "t",
    );
    expect(segments).toEqual([
      {
        id: "t-s0",
        text: "Halves and quarters",
        startUs: 31_000_000,
        endUs: 32_500_000,
        words: [
          {
            id: "t-s0-w0",
            text: "Halves",
            startUs: 31_000_000,
            endUs: 31_400_000,
            confidence: 0.9,
          },
          { id: "t-s0-w1", text: "and", startUs: 31_500_000, endUs: 31_700_000, confidence: null },
          {
            id: "t-s0-w2",
            text: "quarters",
            startUs: 31_800_000,
            endUs: 32_500_000,
            confidence: null,
          },
        ],
      },
    ]);
  });

  it("clamps to the chunk, removes overlaps and empty items, and strips control characters", () => {
    const segments = normalizeProviderResult(
      {
        segments: [
          { text: "late", start: 29, end: 40, words: [{ text: "late", start: 29, end: 40 }] },
          {
            text: "a\u0007b",
            start: 5,
            end: 9,
            words: [
              { text: "early", start: 5, end: 7 },
              { text: "overlap", start: 6, end: 8 },
              { text: " ", start: 8, end: 9 },
            ],
          },
          { text: "", start: 10, end: 11 },
        ],
      },
      chunk,
      "t",
    );
    expect(segments.map((segment) => [segment.text, segment.startUs, segment.endUs])).toEqual([
      ["ab", 35_000_000, 38_000_000],
      ["late", 59_000_000, 60_000_000],
    ]);
    expect(segments[0]?.words.map((word) => [word.text, word.startUs, word.endUs])).toEqual([
      ["early", 35_000_000, 37_000_000],
      ["overlap", 37_000_000, 38_000_000],
    ]);
  });

  it("rejects output that is not a transcription result", () => {
    for (const raw of [
      null,
      "text",
      { segments: [{ text: "x", start: -1, end: 1 }] },
      { segments: "x" },
    ]) {
      expect(() => normalizeProviderResult(raw, chunk, "t")).toThrow(TranscriptionError);
    }
  });
});

describe("runTranscription", () => {
  const chunks = [
    { startUs: 0, endUs: 2_000_000 },
    { startUs: 2_000_000, endUs: 4_000_000 },
    { startUs: 4_000_000, endUs: 5_000_000 },
  ];

  it("transcribes each chunk, sends only audio and language, and reports progress", async () => {
    const provider = new FakeTranscriptionProvider({ wordsPerChunk: 2 });
    const updates: ChunkUpdate[] = [];
    const result = await runTranscription({
      provider,
      language: "fr",
      chunks,
      readChunk: (range) => Promise.resolve(chunkFor(range)),
      base: base(),
      onChunk: (update) => {
        updates.push(update);
      },
    });
    expect(result.transcript.status).toBe("completed");
    expect(result.transcript.language).toBe("fr");
    expect(result.transcript.segments.map((segment) => [segment.text, segment.startUs])).toEqual([
      ["today we", 0],
      ["learn about", 2_000_000],
      ["fractions and", 4_000_000],
    ]);
    expect(updates.map((update) => [update.done, update.transcript.status])).toEqual([
      [1, "processing"],
      [2, "processing"],
      [3, "completed"],
    ]);
    for (const request of provider.requests) {
      expect(Object.keys(request).sort()).toEqual(["audio", "language", "signal"]);
      expect(Object.keys(request.audio).sort()).toEqual([
        "bytes",
        "channels",
        "mimeType",
        "sampleRate",
      ]);
    }
    expect(provider.requests.map((request) => request.audio.bytes.byteLength)).toEqual([
      44 + 64_000,
      44 + 64_000,
      44 + 32_000,
    ]);
  });

  it("retries a temporary failure once, then records the range as failed and continues", async () => {
    const provider = new FakeTranscriptionProvider({
      respond: (index) =>
        index === 1 || index === 2
          ? new TranscriptionError(
              TRANSCRIPTION_ERROR_CODES.providerFailed,
              "secret provider detail https://x",
              true,
            )
          : index === 3
            ? { not: "a result" }
            : undefined,
    });
    const result = await runTranscription({
      provider,
      language: "en",
      chunks,
      readChunk: (range) => Promise.resolve(chunkFor(range)),
      base: base(),
    });
    // Request 0: chunk 1. Requests 1 and 2: chunk 2 (retried). Requests 3 and 4: chunk 3,
    // invalid output then a good retry.
    expect(provider.requests).toHaveLength(5);
    expect(result.transcript.status).toBe("partial");
    expect(result.failedRanges).toEqual([
      {
        range: chunks[1],
        code: TRANSCRIPTION_ERROR_CODES.providerFailed,
        message: "The transcription service could not transcribe this part.",
      },
    ]);
    expect(result.transcript.failedRanges).toEqual([chunks[1]]);
    expect(result.transcript.segments.map((segment) => segment.startUs)).toEqual([0, 4_000_000]);
  });

  it("does not retry permanent failures and fails when nothing was transcribed", async () => {
    const provider = new FakeTranscriptionProvider({
      respond: () => new TranscriptionError(TRANSCRIPTION_ERROR_CODES.providerFailed, "no", false),
    });
    const result = await runTranscription({
      provider,
      language: "en",
      chunks: chunks.slice(0, 2),
      readChunk: (range) => Promise.resolve(chunkFor(range)),
      base: base(),
    });
    expect(provider.requests).toHaveLength(2);
    expect(result.transcript.status).toBe("failed");
  });

  it("keeps earlier segments outside the new ranges and replaces those inside", async () => {
    const earlier: TranscriptV1 = {
      ...base(),
      status: "partial",
      failedRanges: [{ startUs: 2_000_000, endUs: 4_000_000 }],
      segments: [
        { id: "old-1", text: "keep", startUs: 100_000, endUs: 500_000, words: [] },
        { id: "old-2", text: "replace", startUs: 2_100_000, endUs: 2_500_000, words: [] },
      ],
    };
    const result = await runTranscription({
      provider: new FakeTranscriptionProvider({ words: ["new"], wordsPerChunk: 1 }),
      language: "en",
      chunks: [chunks[1] as TimeRange],
      readChunk: (range) => Promise.resolve(chunkFor(range)),
      base: earlier,
    });
    expect(result.transcript.segments.map((segment) => segment.text)).toEqual(["keep", "new"]);
    expect(result.transcript.failedRanges).toEqual([]);
    expect(result.transcript.status).toBe("completed");
  });

  it("marks unread audio and cancelled chunks as failed ranges", async () => {
    const controller = new AbortController();
    const result = await runTranscription({
      provider: new FakeTranscriptionProvider(),
      language: "en",
      chunks,
      readChunk: (range) => {
        if (range.startUs === 0) return Promise.reject(new Error("EIO /secret/path"));
        controller.abort();
        return Promise.resolve(chunkFor(range));
      },
      base: base(),
      signal: controller.signal,
    });
    expect(result.failedRanges.map((item) => [item.range.startUs, item.code])).toEqual([
      [0, TRANSCRIPTION_ERROR_CODES.audioUnavailable],
      [2_000_000, TRANSCRIPTION_ERROR_CODES.cancelled],
      [4_000_000, TRANSCRIPTION_ERROR_CODES.cancelled],
    ]);
    expect(JSON.stringify(result)).not.toContain("secret");
  });
});

describe("WAV chunks", () => {
  it("finds the samples of a time range and rewraps them", () => {
    const samples = new Uint8Array(32_000).map((_, index) => index % 251);
    const file = wrapPcm16(samples, SAMPLE_RATE, 1);
    const layout = parseWavHeader(file.subarray(0, 4_096), file.byteLength);
    expect(layout).toEqual({
      sampleRate: 16_000,
      channels: 1,
      bitsPerSample: 16,
      dataOffset: 44,
      dataLength: 32_000,
    });
    // 0.25 s to 0.5 s is frames 4000 to 8000.
    expect(sampleByteRange(layout, 250_000, 500_000)).toEqual({ start: 44 + 8_000, length: 8_000 });
    expect(sampleByteRange(layout, 900_000, 5_000_000)).toEqual({
      start: 44 + 28_800,
      length: 3_200,
    });
    expect(() => parseWavHeader(new Uint8Array(20), 20)).toThrow();
  });
});
