import type { TranscriptionProviderInfoV1 } from "@opencut/contracts";

import type { TranscriptionProvider, TranscriptionRequest } from "./provider.js";

/*
 * A deterministic, local transcription provider for tests and development. It never
 * sends anything anywhere. For each request it returns words from a script, spaced
 * evenly across the chunk's audio duration, and records what it received so tests can
 * check that only the consented audio and the language were sent.
 */

export interface FakeTranscriptionProviderOptions {
  readonly id?: string;
  /** Words returned per chunk, cycling through the list. */
  readonly words?: readonly string[];
  readonly wordsPerChunk?: number;
  /** Return this instead of a result, or throw it, for the Nth request (0-based). */
  readonly respond?: (requestIndex: number, request: TranscriptionRequest) => unknown;
  readonly location?: TranscriptionProviderInfoV1["location"];
}

export const FAKE_PROVIDER_ID = "fake-local";

export class FakeTranscriptionProvider implements TranscriptionProvider {
  public readonly info: TranscriptionProviderInfoV1;
  public readonly requests: TranscriptionRequest[] = [];
  readonly #words: readonly string[];
  readonly #wordsPerChunk: number;
  readonly #respond: FakeTranscriptionProviderOptions["respond"];
  #next = 0;

  public constructor(options: FakeTranscriptionProviderOptions = {}) {
    const location = options.location ?? "local";
    this.info = {
      id: options.id ?? FAKE_PROVIDER_ID,
      name: "Test transcription",
      destination:
        location === "local" ? "This computer (test provider)" : "transcribe.example.test",
      location,
      contentCategories: ["audio"],
      supportsWordTiming: true,
      languages: ["en", "fr", "es"],
    };
    this.#words = options.words ?? ["today", "we", "learn", "about", "fractions", "and", "halves"];
    this.#wordsPerChunk = options.wordsPerChunk ?? 4;
    this.#respond = options.respond;
  }

  public async transcribe(request: TranscriptionRequest): Promise<unknown> {
    const index = this.requests.length;
    this.requests.push(request);
    if (request.signal.aborted) throw request.signal.reason;
    if (this.#respond !== undefined) {
      const response = this.#respond(index, request);
      if (response instanceof Error) throw response;
      if (response !== undefined) return response instanceof Promise ? await response : response;
    }
    const { bytes, sampleRate, channels } = request.audio;
    const seconds = Math.max(0, bytes.byteLength - 44) / (sampleRate * channels * 2);
    const count = this.#wordsPerChunk;
    const slot = seconds / count;
    const words = Array.from({ length: count }, (_, position) => {
      const text = this.#words[this.#next++ % this.#words.length] ?? "word";
      return { text, start: position * slot, end: position * slot + slot * 0.8, confidence: 0.9 };
    });
    return {
      segments: [{ text: words.map((word) => word.text).join(" "), start: 0, end: seconds, words }],
    };
  }
}
