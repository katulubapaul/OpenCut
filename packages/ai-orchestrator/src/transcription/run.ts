import type {
  TimeRange,
  TranscriptSegmentV1,
  TranscriptV1,
  TranscriptionFailedRangeV1,
} from "@opencut/contracts";

import { normalizeProviderResult } from "./normalize.js";
import {
  TRANSCRIPTION_ERROR_CODES,
  TranscriptionError,
  type TranscriptionAudioChunk,
  type TranscriptionProvider,
} from "./provider.js";
import { abortable } from "../shared/abortable.js";
import { overlaps } from "./ranges.js";

/*
 * Runs one transcription over consented chunks. Each chunk is sent on its own; a chunk
 * that fails (after one retry when the failure may be temporary) becomes a failed range
 * and the run continues. After every chunk the merged Transcript is reported, so partial
 * results are stored as they arrive. Segments from earlier transcriptions of the same
 * asset outside the chunks are kept; segments inside a re-transcribed chunk are replaced.
 */

export interface RunTranscriptionOptions {
  readonly provider: TranscriptionProvider;
  readonly language: string;
  readonly chunks: readonly TimeRange[];
  /** Reads the audio for one chunk. */
  readonly readChunk: (range: TimeRange) => Promise<TranscriptionAudioChunk>;
  /** The Transcript to extend, or a new empty one. */
  readonly base: TranscriptV1;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Called after each chunk with the merged Transcript and progress. */
  readonly onChunk?: (update: ChunkUpdate) => Promise<void> | void;
}

export interface ChunkUpdate {
  readonly transcript: TranscriptV1;
  readonly completedRanges: readonly TimeRange[];
  readonly failedRanges: readonly TranscriptionFailedRangeV1[];
  readonly done: number;
  readonly total: number;
}

export interface TranscriptionRunResult {
  readonly transcript: TranscriptV1;
  readonly completedRanges: readonly TimeRange[];
  readonly failedRanges: readonly TranscriptionFailedRangeV1[];
}

export const DEFAULT_TRANSCRIPTION_TIMEOUT_MS = 120_000;

/** Plain-language reasons by code. Provider error text is never shown or stored. */
const FAILURE_MESSAGES: Readonly<Record<string, string>> = {
  [TRANSCRIPTION_ERROR_CODES.providerFailed]:
    "The transcription service could not transcribe this part.",
  [TRANSCRIPTION_ERROR_CODES.providerTimeout]: "The transcription service did not answer in time.",
  [TRANSCRIPTION_ERROR_CODES.invalidOutput]:
    "The transcription service returned a result OpenCut could not read.",
  [TRANSCRIPTION_ERROR_CODES.audioUnavailable]: "The audio for this part could not be read.",
  [TRANSCRIPTION_ERROR_CODES.cancelled]: "Transcription was cancelled before this part.",
  [TRANSCRIPTION_ERROR_CODES.interrupted]:
    "Transcription stopped before this part because OpenCut closed.",
};

export function failureMessage(code: string): string {
  return FAILURE_MESSAGES[code] ?? "This part could not be transcribed.";
}

function toFailure(error: unknown): TranscriptionError {
  if (error instanceof TranscriptionError) return error;
  if (error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")) {
    return new TranscriptionError(
      TRANSCRIPTION_ERROR_CODES.providerTimeout,
      failureMessage(TRANSCRIPTION_ERROR_CODES.providerTimeout),
      true,
    );
  }
  return new TranscriptionError(
    TRANSCRIPTION_ERROR_CODES.providerFailed,
    failureMessage(TRANSCRIPTION_ERROR_CODES.providerFailed),
    true,
  );
}

function mergeSegments(
  existing: readonly TranscriptSegmentV1[],
  replaced: TimeRange,
  added: readonly TranscriptSegmentV1[],
): TranscriptSegmentV1[] {
  const kept = existing.filter(
    (segment) => !overlaps({ startUs: segment.startUs, endUs: segment.endUs }, replaced),
  );
  return [...kept, ...added].sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs);
}

function statusOf(failed: number, completed: number, finished: boolean): TranscriptV1["status"] {
  if (!finished) return "processing";
  if (failed === 0) return "completed";
  return completed === 0 ? "failed" : "partial";
}

export async function runTranscription(
  options: RunTranscriptionOptions,
): Promise<TranscriptionRunResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TRANSCRIPTION_TIMEOUT_MS;
  let transcript: TranscriptV1 = {
    ...options.base,
    language: options.language,
    status: "processing",
  };
  const completedRanges: TimeRange[] = [];
  const failedRanges: TranscriptionFailedRangeV1[] = [];

  const transcribeChunk = async (range: TimeRange): Promise<TranscriptSegmentV1[]> => {
    let chunk: TranscriptionAudioChunk;
    try {
      chunk = await options.readChunk(range);
    } catch {
      throw new TranscriptionError(
        TRANSCRIPTION_ERROR_CODES.audioUnavailable,
        failureMessage(TRANSCRIPTION_ERROR_CODES.audioUnavailable),
      );
    }
    const signals: AbortSignal[] = [
      AbortSignal.timeout(timeoutMs),
      ...(options.signal === undefined ? [] : [options.signal]),
    ];
    // Only the audio and the language are sent.
    const signal = AbortSignal.any(signals);
    const raw = await abortable(
      options.provider.transcribe({
        audio: {
          mimeType: chunk.mimeType,
          sampleRate: chunk.sampleRate,
          channels: chunk.channels,
          bytes: chunk.bytes,
        },
        language: options.language,
        signal,
      }),
      signal,
    );
    return normalizeProviderResult(raw, range, `${transcript.id}-${String(range.startUs)}`);
  };

  // A function, so each check reads the signal again after awaits.
  const aborted = (): boolean => options.signal?.aborted === true;
  for (const [index, range] of options.chunks.entries()) {
    if (aborted()) {
      for (const remaining of options.chunks.slice(index)) {
        failedRanges.push({
          range: remaining,
          code: TRANSCRIPTION_ERROR_CODES.cancelled,
          message: failureMessage(TRANSCRIPTION_ERROR_CODES.cancelled),
        });
      }
      break;
    }
    let segments: TranscriptSegmentV1[] | null = null;
    let failure: TranscriptionError | null = null;
    for (let attempt = 0; attempt < 2 && segments === null; attempt += 1) {
      try {
        segments = await transcribeChunk(range);
      } catch (error) {
        failure = aborted()
          ? new TranscriptionError(
              TRANSCRIPTION_ERROR_CODES.cancelled,
              failureMessage(TRANSCRIPTION_ERROR_CODES.cancelled),
            )
          : toFailure(error);
        if (!failure.retryable || aborted()) break;
      }
    }
    if (segments !== null) {
      completedRanges.push(range);
      transcript = { ...transcript, segments: mergeSegments(transcript.segments, range, segments) };
    } else {
      const code = failure?.code ?? TRANSCRIPTION_ERROR_CODES.providerFailed;
      failedRanges.push({ range, code, message: failureMessage(code) });
    }
    const finished = index === options.chunks.length - 1;
    transcript = {
      ...transcript,
      status: statusOf(failedRanges.length, completedRanges.length, finished),
      failedRanges: mergeFailed(options.base.failedRanges, completedRanges, failedRanges),
    };
    await options.onChunk?.({
      transcript,
      completedRanges: [...completedRanges],
      failedRanges: [...failedRanges],
      done: index + 1,
      total: options.chunks.length,
    });
  }
  if (options.chunks.length === 0 || transcript.status === "processing") {
    transcript = {
      ...transcript,
      status: statusOf(failedRanges.length, completedRanges.length, true),
      failedRanges: mergeFailed(options.base.failedRanges, completedRanges, failedRanges),
    };
  }
  return { transcript, completedRanges, failedRanges };
}

/** Earlier failed ranges minus newly completed ones, plus new failures, sorted. */
function mergeFailed(
  earlier: readonly TimeRange[],
  completed: readonly TimeRange[],
  failed: readonly TranscriptionFailedRangeV1[],
): TimeRange[] {
  const stillFailed = earlier.filter((range) => !completed.some((done) => overlaps(done, range)));
  const all = [...stillFailed, ...failed.map((item) => item.range)];
  const unique = new Map(
    all.map((range) => [`${String(range.startUs)}-${String(range.endUs)}`, range]),
  );
  return [...unique.values()].sort((a, b) => a.startUs - b.startUs);
}
