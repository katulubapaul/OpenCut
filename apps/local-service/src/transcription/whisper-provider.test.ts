import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";

import { TRANSCRIPTION_ERROR_CODES } from "@opencut/ai-orchestrator";
import { describe, expect, it } from "vitest";

import { parseWhisperJson, WhisperCppProvider, type RunProgram } from "./whisper-provider.js";

const word = (text: string, from: number, to: number, p = 0.9) => ({
  offsets: { from, to },
  text: ` ${text}`,
  tokens: [{ text: ` ${text}`, p }],
});

describe("parsing whisper.cpp output", () => {
  it("keeps words with their times and confidence, and groups them into sentences", () => {
    const result = parseWhisperJson({
      transcription: [
        { offsets: { from: 0, to: 300 }, text: "", tokens: [{ text: "[_BEG_]", p: 0.8 }] },
        word("Today", 300, 700),
        word("we", 700, 900, 0.5),
        {
          offsets: { from: 900, to: 1500 },
          text: " learn.",
          tokens: [
            { text: " learn", p: 1 },
            { text: ".", p: 0.6 },
          ],
        },
        word("Halves", 1600, 2100),
        // A long pause starts a new sentence even without a full stop.
        word("first", 2200, 2500),
        word("then", 4000, 4300),
        { offsets: { from: 4300, to: 5000 }, text: " [BLANK_AUDIO]", tokens: [] },
      ],
    });
    expect(result.segments).toEqual([
      {
        text: "Today we learn.",
        start: 0.3,
        end: 1.5,
        words: [
          { text: "Today", start: 0.3, end: 0.7, confidence: 0.9 },
          { text: "we", start: 0.7, end: 0.9, confidence: 0.5 },
          { text: "learn.", start: 0.9, end: 1.5, confidence: 0.8 },
        ],
      },
      {
        text: "Halves first",
        start: 1.6,
        end: 2.5,
        words: [
          { text: "Halves", start: 1.6, end: 2.1, confidence: 0.9 },
          { text: "first", start: 2.2, end: 2.5, confidence: 0.9 },
        ],
      },
      {
        text: "then",
        start: 4,
        end: 4.3,
        words: [{ text: "then", start: 4, end: 4.3, confidence: 0.9 }],
      },
    ]);
  });

  it("cuts a word stretched over the pause after it to the length of its tokens", () => {
    // whisper.cpp with voice activity detection, after a 9 s pause (see tokenSpanMs).
    // Token times are in the joined-up speech, so only their length is used.
    const result = parseWhisperJson({
      transcription: [
        {
          offsets: { from: 10_150, to: 19_530 },
          text: " country.",
          tokens: [
            { text: " country", p: 1, offsets: { from: 7_980, to: 8_560 } },
            { text: ".", p: 1, offsets: { from: 8_620, to: 8_860 } },
            { text: "[_TT_444]", p: 1, offsets: { from: 8_880, to: 8_880 } },
          ],
        },
        {
          offsets: { from: 19_530, to: 19_900 },
          text: " And",
          tokens: [{ text: " And", p: 1, offsets: { from: 8_900, to: 9_090 } }],
        },
        // A word whose tokens match it (no stretch, or without token times) is kept.
        {
          offsets: { from: 19_900, to: 20_040 },
          text: " so",
          tokens: [{ text: " so", p: 1, offsets: { from: 9_250, to: 9_390 } }],
        },
        word("my", 20_040, 20_300),
      ],
    });
    expect(result.segments.flatMap((segment) => segment.words)).toEqual([
      { text: "country.", start: 10.15, end: 11.03, confidence: 1 },
      { text: "And", start: 19.53, end: 19.9, confidence: 1 },
      { text: "so", start: 19.9, end: 20.04, confidence: 1 },
      { text: "my", start: 20.04, end: 20.3, confidence: 0.9 },
    ]);
  });

  it("rejects output that is not whisper.cpp's", () => {
    expect(() => parseWhisperJson({ text: "hello" })).toThrow(/unreadable/);
    expect(parseWhisperJson({ transcription: [] })).toEqual({ segments: [] });
  });
});

const request = (language = "en", signal = new AbortController().signal) => ({
  audio: {
    mimeType: "audio/wav" as const,
    sampleRate: 16_000,
    channels: 1,
    bytes: new Uint8Array([82, 73, 70, 70]),
  },
  language,
  signal,
});

describe("running whisper.cpp", () => {
  it("passes only the audio file, the model and the language, and cleans up", async () => {
    let seen: { file: string; args: readonly string[]; env: NodeJS.ProcessEnv } | undefined;
    let audio: Buffer | undefined;
    const run: RunProgram = async (file, args, options) => {
      seen = { file, args, env: options.env };
      audio = await readFile(args[args.indexOf("--file") + 1]!);
      const output = args[args.indexOf("--output-file") + 1]!;
      await writeFile(
        `${output}.json`,
        JSON.stringify({ transcription: [word("Hello.", 0, 500)] }),
      );
    };
    const provider = new WhisperCppProvider({
      executablePath: "/opt/whisper/whisper-cli",
      modelPath: "/opt/whisper/model.bin",
      vadModelPath: "/opt/whisper/vad.bin",
      threads: 3,
      run,
    });
    expect(provider.info).toMatchObject({ location: "local", destination: "This computer" });
    const result = await provider.transcribe(request("sw"));
    expect(result).toEqual({
      segments: [
        {
          text: "Hello.",
          start: 0,
          end: 0.5,
          words: [{ text: "Hello.", start: 0, end: 0.5, confidence: 0.9 }],
        },
      ],
    });
    expect(seen?.file).toBe("/opt/whisper/whisper-cli");
    const args = seen!.args;
    expect(args.slice(0, 2)).toEqual(["--model", "/opt/whisper/model.bin"]);
    expect(args).toEqual(
      expect.arrayContaining([
        "--language",
        "sw",
        "--threads",
        "3",
        "--vad-model",
        "/opt/whisper/vad.bin",
      ]),
    );
    expect([...audio!]).toEqual([82, 73, 70, 70]);
    // The program gets no OpenCut settings or secrets.
    expect(Object.keys(seen!.env).every((name) => !name.startsWith("OPENCUT_"))).toBe(true);
    // The temporary folder is gone.
    expect(existsSync(args[args.indexOf("--file") + 1]!)).toBe(false);
  });

  it("reports failures without the program's output, and refuses unknown languages", async () => {
    const failing = new WhisperCppProvider({
      executablePath: "whisper-cli",
      modelPath: "model.bin",
      run: () => Promise.reject(new Error("ggml_init: secret details")),
    });
    await expect(failing.transcribe(request())).rejects.toMatchObject({
      code: TRANSCRIPTION_ERROR_CODES.providerFailed,
      message: "Speech recognition on this computer failed for this part of the audio.",
      retryable: true,
    });
    const slow = new WhisperCppProvider({
      executablePath: "whisper-cli",
      modelPath: "model.bin",
      run: () => Promise.reject(Object.assign(new Error("timeout"), { killed: true })),
    });
    await expect(slow.transcribe(request())).rejects.toMatchObject({
      code: TRANSCRIPTION_ERROR_CODES.providerTimeout,
    });
    await expect(failing.transcribe(request("xx"))).rejects.toThrow(/does not support/);
  });

  it("stops when the transcription is cancelled", async () => {
    const controller = new AbortController();
    const provider = new WhisperCppProvider({
      executablePath: "whisper-cli",
      modelPath: "model.bin",
      run: (_file, _args, options) =>
        new Promise((_resolve, reject) => {
          options.signal.addEventListener("abort", () => reject(new Error("killed")));
          controller.abort(new Error("cancelled"));
        }),
    });
    await expect(provider.transcribe(request("en", controller.signal))).rejects.toThrow(
      "cancelled",
    );
  });
});

/*
 * With whisper.cpp itself: OPENCUT_TEST_WHISPER_PATH, OPENCUT_TEST_WHISPER_MODEL and
 * OPENCUT_TEST_WHISPER_SPEECH (a WAV file of "And so, my fellow Americans, ask not what your
 * country can do for you, ask what you can do for your country", whisper.cpp's
 * samples/jfk.wav). CI sets them up.
 */
const real = {
  executablePath: process.env.OPENCUT_TEST_WHISPER_PATH ?? "",
  modelPath: process.env.OPENCUT_TEST_WHISPER_MODEL ?? "",
  speech: process.env.OPENCUT_TEST_WHISPER_SPEECH ?? "",
  vad: process.env.OPENCUT_TEST_WHISPER_VAD_MODEL ?? null,
};
const haveWhisper = [real.executablePath, real.modelPath, real.speech].every(
  (path) => path !== "" && existsSync(path),
);

describe.skipIf(!haveWhisper)("whisper.cpp on this computer", () => {
  it("transcribes speech with word times", async () => {
    const provider = new WhisperCppProvider({
      executablePath: real.executablePath,
      modelPath: real.modelPath,
      vadModelPath: real.vad,
    });
    const result = (await provider.transcribe({
      ...request("en"),
      audio: { ...request().audio, bytes: new Uint8Array(await readFile(real.speech)) },
    })) as { segments: { words?: { text: string; start: number }[] }[] };
    const words = result.segments.flatMap((segment) => segment.words ?? []);
    const text = words.map((item) => item.text.toLowerCase().replace(/[^a-z]/g, "")).join(" ");
    expect(text).toContain("ask not what your country can do for you");
    // "country" first ends the first half of the sentence, at about 6 s.
    const country = words.find((item) => item.text.toLowerCase().startsWith("country"));
    expect(country?.start).toBeGreaterThan(5);
    expect(country?.start).toBeLessThan(7);
  }, 120_000);
});
