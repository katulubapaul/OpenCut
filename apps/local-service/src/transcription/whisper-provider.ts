import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

import {
  TRANSCRIPTION_ERROR_CODES,
  TranscriptionError,
  type ProviderTranscriptionResult,
  type TranscriptionProvider,
  type TranscriptionRequest,
} from "@opencut/ai-orchestrator";
import type { TranscriptionProviderInfoV1 } from "@opencut/contracts";

/*
 * Speech-to-text on this computer with whisper.cpp (https://github.com/ggml-org/whisper.cpp).
 *
 * Each chunk of audio (a WAV file of up to 30 s, from the transcription service) is written
 * to a private temporary folder and transcribed by `whisper-cli`, which runs as a separate
 * program with no network access of its own and only the arguments it needs. Nothing
 * leaves this computer. The result has one entry per word (`--max-len 1 --split-on-word`)
 * with its start, end and confidence; words are grouped into sentences here.
 *
 * A voice activity model (Silero), when present, skips silence, so long pauses in a lesson
 * do not produce invented words.
 */

export const WHISPER_PROVIDER_ID = "whisper-local";

/** Languages offered, as whisper.cpp's codes (ISO 639-1). The model knows about 100. */
export const WHISPER_LANGUAGES: readonly string[] = [
  "en",
  "fr",
  "es",
  "pt",
  "de",
  "it",
  "nl",
  "sw",
  "ar",
  "hi",
  "bn",
  "ur",
  "zh",
  "ja",
  "ko",
  "id",
  "ms",
  "vi",
  "th",
  "tr",
  "ru",
  "uk",
  "pl",
  "ro",
  "el",
  "he",
  "fa",
  "am",
  "yo",
  "ha",
  "af",
  "tl",
  "sv",
  "da",
  "no",
  "fi",
  "cs",
  "hu",
];

export interface WhisperProviderOptions {
  /** The `whisper-cli` program. */
  readonly executablePath: string;
  /** A ggml Whisper model, such as ggml-base-q5_1.bin. */
  readonly modelPath: string;
  /** A ggml Silero voice activity model, or null to transcribe silence too. */
  readonly vadModelPath?: string | null;
  /** Threads for one chunk. Default: the cores, minus one, at most 8. */
  readonly threads?: number;
  /** Longest time one chunk may take. Default 10 minutes (slow computers, large models). */
  readonly timeoutMs?: number;
  /** Where to make the private temporary folders. Default the system's. */
  readonly temporaryRoot?: string;
  /** Runs a program; for tests. */
  readonly run?: RunProgram;
}

export type RunProgram = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; signal: AbortSignal; env: NodeJS.ProcessEnv },
) => Promise<void>;

const runWithExecFile: RunProgram = (file, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        timeout: options.timeoutMs,
        signal: options.signal,
        env: options.env,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
      },
      (error) => (error === null ? resolve() : reject(error)),
    );
  });

/** whisper-cli's JSON output (`--output-json --output-json-full`), as far as it is used. */
interface WhisperJson {
  readonly transcription?: readonly {
    readonly offsets?: { readonly from?: number; readonly to?: number };
    readonly text?: string;
    readonly tokens?: readonly {
      readonly text?: string;
      readonly p?: number;
      readonly offsets?: { readonly from?: number; readonly to?: number };
    }[];
  }[];
}

/**
 * How long a word's own tokens last, in milliseconds, or null when they do not say.
 *
 * With voice activity detection, whisper.cpp recognizes only the speech, joined up, and
 * maps times back to the recording. It stretches the last word before a silence to the
 * start of the next speech: after a 9 s pause, "country." lasted from 10.2 s to 19.5 s.
 * The word's tokens keep their real length (0.9 s), so the word is cut to that.
 */
function tokenSpanMs(
  tokens: NonNullable<WhisperJson["transcription"]>[number]["tokens"],
): number | null {
  const timed = (tokens ?? []).filter(
    (token) =>
      !/^\[.*\]$/.test((token.text ?? "").trim()) &&
      typeof token.offsets?.from === "number" &&
      typeof token.offsets.to === "number",
  );
  const first = timed[0]?.offsets?.from;
  const last = timed.at(-1)?.offsets?.to;
  return typeof first === "number" && typeof last === "number" && last >= first
    ? last - first
    : null;
}

/** A word lasting this much longer than its tokens, in milliseconds, is cut to them. */
const STRETCH_TOLERANCE_MS = 200;

interface Word {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  readonly confidence: number | null;
}

/** A pause of at least this long, in seconds, starts a new sentence. */
const SENTENCE_GAP_S = 1.2;
/** At most this many words in one sentence. */
const SENTENCE_MAX_WORDS = 40;

/** Turns whisper-cli's per-word JSON into the provider result: words grouped into sentences. */
export function parseWhisperJson(json: unknown): ProviderTranscriptionResult {
  const entries = (json as WhisperJson | null)?.transcription;
  if (!Array.isArray(entries)) {
    throw new TranscriptionError(
      TRANSCRIPTION_ERROR_CODES.invalidOutput,
      "The speech recognizer returned an unreadable result.",
    );
  }
  const words: Word[] = [];
  for (const entry of entries as NonNullable<WhisperJson["transcription"]>) {
    const text = (entry.text ?? "").trim();
    // Empty entries, and markers such as [BLANK_AUDIO] or [_BEG_], are not words.
    if (text === "" || /^\[.*\]$/.test(text)) continue;
    const from = entry.offsets?.from;
    const to = entry.offsets?.to;
    if (typeof from !== "number" || typeof to !== "number" || !(to >= from)) continue;
    const spoken = (entry.tokens ?? []).filter(
      (token) => typeof token.p === "number" && !/^\[.*\]$/.test((token.text ?? "").trim()),
    );
    const confidence =
      spoken.length === 0
        ? null
        : Math.min(
            1,
            Math.max(0, spoken.reduce((sum, token) => sum + (token.p ?? 0), 0) / spoken.length),
          );
    const span = tokenSpanMs(entry.tokens);
    const end = span !== null && to - from > span + STRETCH_TOLERANCE_MS ? from + span : to;
    words.push({ text, start: from / 1000, end: end / 1000, confidence });
  }

  const segments: ProviderTranscriptionResult["segments"] = [];
  let current: Word[] = [];
  const flush = () => {
    const first = current[0];
    const last = current.at(-1);
    if (first !== undefined && last !== undefined) {
      segments.push({
        text: current.map((word) => word.text).join(" "),
        start: first.start,
        end: last.end,
        words: current.map((word) => ({ ...word })),
      });
    }
    current = [];
  };
  for (const word of words) {
    const previous = current.at(-1);
    if (previous !== undefined && word.start - previous.end >= SENTENCE_GAP_S) flush();
    current.push(word);
    if (/[.!?]["')\]]?$/.test(word.text) || current.length >= SENTENCE_MAX_WORDS) flush();
  }
  flush();
  return { segments };
}

export class WhisperCppProvider implements TranscriptionProvider {
  public readonly info: TranscriptionProviderInfoV1 = {
    id: WHISPER_PROVIDER_ID,
    name: "Speech recognition on this computer (Whisper)",
    destination: "This computer",
    location: "local",
    contentCategories: ["audio"],
    supportsWordTiming: true,
    languages: [...WHISPER_LANGUAGES],
  };
  readonly #options: WhisperProviderOptions;
  readonly #run: RunProgram;

  public constructor(options: WhisperProviderOptions) {
    this.#options = options;
    this.#run = options.run ?? runWithExecFile;
  }

  public async transcribe(request: TranscriptionRequest): Promise<unknown> {
    if (request.signal.aborted) throw request.signal.reason;
    if (!WHISPER_LANGUAGES.includes(request.language)) {
      throw new TranscriptionError(
        TRANSCRIPTION_ERROR_CODES.providerFailed,
        `Speech recognition on this computer does not support the language "${request.language}".`,
      );
    }
    const folder = await mkdtemp(join(this.#options.temporaryRoot ?? tmpdir(), "opencut-whisper-"));
    try {
      const audio = join(folder, "chunk.wav");
      const output = join(folder, "result");
      await writeFile(audio, request.audio.bytes);
      const threads = this.#options.threads ?? Math.max(1, Math.min(8, availableParallelism() - 1));
      const vad = this.#options.vadModelPath ?? null;
      const args = [
        ...["--model", this.#options.modelPath, "--file", audio],
        ...["--language", request.language, "--threads", String(threads)],
        ...["--output-json", "--output-json-full", "--output-file", output],
        // One entry per word, split on whole words, with no other output.
        ...["--max-len", "1", "--split-on-word", "--no-prints"],
        // Leave out sounds that are not speech, such as (music) or [laughs].
        "--suppress-nst",
        ...(vad === null ? [] : ["--vad", "--vad-model", vad]),
      ];
      try {
        await this.#run(this.#options.executablePath, args, {
          timeoutMs: this.#options.timeoutMs ?? 10 * 60 * 1000,
          signal: request.signal,
          // Only what the program needs to start; no settings or keys of OpenCut's.
          env: minimalEnvironment(),
        });
      } catch (error) {
        if (request.signal.aborted) throw request.signal.reason;
        const timedOut =
          typeof error === "object" && error !== null && "killed" in error && error.killed === true;
        throw new TranscriptionError(
          timedOut
            ? TRANSCRIPTION_ERROR_CODES.providerTimeout
            : TRANSCRIPTION_ERROR_CODES.providerFailed,
          timedOut
            ? "Speech recognition took too long on this part of the audio."
            : "Speech recognition on this computer failed for this part of the audio.",
          true,
        );
      }
      let json: unknown;
      try {
        json = JSON.parse(await readFile(`${output}.json`, "utf8"));
      } catch {
        throw new TranscriptionError(
          TRANSCRIPTION_ERROR_CODES.invalidOutput,
          "The speech recognizer returned an unreadable result.",
        );
      }
      return parseWhisperJson(json);
    } finally {
      await rm(folder, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

function minimalEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "SYSTEMROOT", "SystemRoot", "WINDIR", "TEMP", "TMP", "TMPDIR"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}
