import type { TimeRange, TranscriptionProviderInfoV1 } from "@opencut/contracts";
import { z } from "zod";

/*
 * Provider-neutral transcription interface. A provider receives one chunk of mono PCM
 * audio and a language, and nothing else: no project name, file paths, existing
 * transcript, or other context. Times in its result are seconds from the start of the
 * chunk's audio. The result is untrusted and validated before use.
 */

export interface TranscriptionAudioChunk {
  /** Source-time range of the asset this audio covers. Not sent to the provider. */
  readonly range: TimeRange;
  readonly mimeType: "audio/wav";
  readonly sampleRate: number;
  readonly channels: number;
  /** A complete WAV file containing only this chunk. */
  readonly bytes: Uint8Array;
}

/** What a provider sees for one request. */
export interface TranscriptionRequest {
  readonly audio: Omit<TranscriptionAudioChunk, "range">;
  readonly language: string;
  readonly signal: AbortSignal;
}

export interface TranscriptionProvider {
  readonly info: TranscriptionProviderInfoV1;
  transcribe(request: TranscriptionRequest): Promise<unknown>;
}

const seconds = z
  .number()
  .finite()
  .min(0)
  .max(24 * 60 * 60);

/** The shape every provider adapter must return. */
export const ProviderTranscriptionResultSchema = z
  .object({
    segments: z
      .array(
        z
          .object({
            text: z.string().max(10_000),
            start: seconds,
            end: seconds,
            words: z
              .array(
                z
                  .object({
                    text: z.string().max(1_000),
                    start: seconds,
                    end: seconds,
                    confidence: z.number().min(0).max(1).nullable().optional(),
                  })
                  .strip(),
              )
              .max(20_000)
              .optional(),
          })
          .strip(),
      )
      .max(10_000),
  })
  .strip();

export type ProviderTranscriptionResult = z.infer<typeof ProviderTranscriptionResultSchema>;

export class TranscriptionError extends Error {
  public readonly code: string;
  /** Whether trying the same range again may succeed. */
  public readonly retryable: boolean;

  public constructor(code: string, message: string, retryable = false) {
    super(message);
    this.name = "TranscriptionError";
    this.code = code;
    this.retryable = retryable;
  }
}

export const TRANSCRIPTION_ERROR_CODES = {
  providerFailed: "TRANSCRIPTION_PROVIDER_FAILED",
  providerTimeout: "TRANSCRIPTION_PROVIDER_TIMEOUT",
  invalidOutput: "TRANSCRIPTION_OUTPUT_INVALID",
  audioUnavailable: "TRANSCRIPTION_AUDIO_UNAVAILABLE",
  cancelled: "TRANSCRIPTION_CANCELLED",
  interrupted: "TRANSCRIPTION_INTERRUPTED",
} as const;
