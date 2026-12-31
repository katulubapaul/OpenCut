import type { CaptionStyle } from "./captions-style.js";
import type { ClipV1, TrackV1 } from "@opencut/contracts";

/*
 * Caption files: SubRip (.srt) and WebVTT (.vtt), the formats YouTube, Vimeo, Moodle,
 * Canvas, Google Classroom and media players read. A caption Track becomes one file,
 * one cue per Caption clip in time order, and a file becomes Caption clips. Times are
 * whole milliseconds, as both formats write them.
 */

export interface CaptionFileCue {
  readonly startUs: number;
  readonly endUs: number;
  readonly text: string;
}

export type CaptionFileFormat = "srt" | "vtt";

/** The cues of a caption Track, in time order. Empty captions are left out. */
export function captionCuesOfTrack(track: TrackV1): CaptionFileCue[] {
  return [...track.clips]
    .sort((a, b) => a.timelineStartUs - b.timelineStartUs || a.id.localeCompare(b.id))
    .flatMap((clip) =>
      clip.generatedContent?.type === "caption" && clip.generatedContent.text.trim() !== ""
        ? [
            {
              startUs: clip.timelineStartUs,
              endUs: clip.timelineStartUs + clip.timelineDurationUs,
              text: clip.generatedContent.text.trim(),
            },
          ]
        : [],
    );
}

function timestamp(us: number, separator: "," | "."): string {
  const ms = Math.max(0, Math.round(us / 1000));
  const two = (value: number) => String(value).padStart(2, "0");
  const hours = Math.floor(ms / 3_600_000);
  const minutes = Math.floor(ms / 60_000) % 60;
  const seconds = Math.floor(ms / 1000) % 60;
  return `${two(hours)}:${two(minutes)}:${two(seconds)}${separator}${String(ms % 1000).padStart(3, "0")}`;
}

/** A cue's text with no blank lines, which would end the cue early in both formats. */
function cueText(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join("\n");
}

export function formatSrt(cues: readonly CaptionFileCue[]): string {
  return cues
    .map(
      (cue, index) =>
        `${String(index + 1)}\n${timestamp(cue.startUs, ",")} --> ${timestamp(cue.endUs, ",")}\n${cueText(cue.text)}\n`,
    )
    .join("\n");
}

export function formatVtt(cues: readonly CaptionFileCue[]): string {
  // "-->" inside text would be read as a timing line; & and < are markup in WebVTT.
  const escape = (text: string) =>
    cueText(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/-->/g, "--&gt;");
  return `WEBVTT\n\n${cues
    .map(
      (cue) =>
        `${timestamp(cue.startUs, ".")} --> ${timestamp(cue.endUs, ".")}\n${escape(cue.text)}\n`,
    )
    .join("\n")}`;
}

export function formatCaptionFile(
  format: CaptionFileFormat,
  cues: readonly CaptionFileCue[],
): string {
  return format === "srt" ? formatSrt(cues) : formatVtt(cues);
}

export class CaptionFileError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "CaptionFileError";
  }
}

/** "01:02:03,456", "01:02:03.456", "02:03.456" (WebVTT may leave out hours). */
const TIME = /(?:(\d{1,3}):)?(\d{1,2}):(\d{2})[,.](\d{1,3})/;
const TIMING = new RegExp(`^\\s*${TIME.source}\\s*-->\\s*${TIME.source}`);

function microseconds(parts: readonly (string | undefined)[]): number {
  const [hours, minutes, seconds, fraction] = parts;
  const ms =
    Number(hours ?? 0) * 3_600_000 +
    Number(minutes) * 60_000 +
    Number(seconds) * 1000 +
    Number((fraction ?? "0").padEnd(3, "0"));
  return ms * 1000;
}

/** Text without WebVTT and SubRip markup: tags such as <b>, <i>, <c.yellow>, <v Name>, {\an8}. */
function plainText(lines: readonly string[]): string {
  return lines
    .map((line) =>
      line
        .replace(/<[^>]*>/g, "")
        .replace(/\{\\[^}]*\}/g, "")
        .replace(/&lt;/g, "<")
        .replace(/&gt;/g, ">")
        .replace(/&nbsp;/g, " ")
        .replace(/&amp;/g, "&")
        .trim(),
    )
    .filter((line) => line !== "")
    .join("\n");
}

/** Largest caption file read: about 60 hours of captions. */
export const MAX_CAPTION_FILE_CHARS = 5_000_000;

/**
 * The cues of an SRT or WebVTT file, in time order. Both formats are recognised by their
 * timing lines, so the file name does not matter. Cue settings, styles, notes and
 * markup are left out; only the timing and the words are kept.
 */
export function parseCaptionFile(contents: string): CaptionFileCue[] {
  if (contents.length > MAX_CAPTION_FILE_CHARS) {
    throw new CaptionFileError("The caption file is too large.");
  }
  const blocks = contents
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split(/\n{2,}/);
  const cues: CaptionFileCue[] = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    const timingIndex = lines.findIndex((line) => TIMING.test(line));
    // Not a cue: the WEBVTT header, NOTE, STYLE and REGION blocks, or stray text.
    if (timingIndex === -1 || /^(NOTE|STYLE|REGION)\b/.test(lines[0] ?? "")) continue;
    const match = TIMING.exec(lines[timingIndex] ?? "");
    if (match === null) continue;
    const startUs = microseconds(match.slice(1, 5));
    const endUs = microseconds(match.slice(5, 9));
    const text = plainText(lines.slice(timingIndex + 1));
    if (text === "" || endUs <= startUs) continue;
    cues.push({ startUs, endUs, text });
  }
  if (cues.length === 0) {
    throw new CaptionFileError(
      "No captions were found. Choose an .srt or .vtt file with timed captions.",
    );
  }
  return cues.sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs);
}

/**
 * Caption clips for cues on a Timeline of `durationUs` (0: no limit), with `style`. A
 * caption Track shows one caption at a time, so a cue that starts before the previous one
 * ends is shortened to fit, or left out when nothing of it is left. Cues past the end are
 * left out, and one that runs past it is cut at the end. Returns the clips and how many
 * cues were left out.
 */
export function captionClipsFromCues(
  cues: readonly CaptionFileCue[],
  options: {
    readonly style: CaptionStyle;
    readonly idPrefix: string;
    readonly durationUs: number;
    /** Moves every cue later (or earlier, negative), as when the video starts later. */
    readonly offsetUs?: number;
  },
): { clips: ClipV1[]; skipped: number } {
  const clips: ClipV1[] = [];
  let skipped = 0;
  let previousEndUs = 0;
  const limit = options.durationUs > 0 ? options.durationUs : Number.MAX_SAFE_INTEGER;
  for (const [index, cue] of cues.entries()) {
    const startUs = Math.max(previousEndUs, cue.startUs + (options.offsetUs ?? 0), 0);
    const endUs = Math.min(cue.endUs + (options.offsetUs ?? 0), limit);
    if (endUs - startUs < 1000) {
      skipped += 1;
      continue;
    }
    previousEndUs = endUs;
    const length = endUs - startUs;
    clips.push({
      id: `${options.idPrefix}-${String(index)}`,
      assetId: null,
      timelineStartUs: startUs,
      timelineDurationUs: length,
      sourceStartUs: 0,
      sourceDurationUs: length,
      transform: null,
      gain: null,
      generatedContent: { type: "caption", text: cue.text, style: { ...options.style } },
    });
  }
  return { clips, skipped };
}
