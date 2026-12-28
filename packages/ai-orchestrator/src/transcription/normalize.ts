import type { TimeRange, TranscriptSegmentV1, TranscriptWordV1 } from "@opencut/contracts";

import {
  ProviderTranscriptionResultSchema,
  TRANSCRIPTION_ERROR_CODES,
  TranscriptionError,
} from "./provider.js";

/*
 * Converts one provider result into Transcript segments on the asset's source time.
 *
 * - Provider times are seconds from the chunk start; they become integer microseconds
 *   offset by the chunk's source start and clamped to the chunk.
 * - Words with no text or no duration after clamping are dropped. Word times are made
 *   non-decreasing so words never overlap.
 * - A segment's interval is the span of its words when it has words, otherwise the
 *   provider's segment times. Segments without text or duration are dropped.
 * - IDs are derived from the chunk start and position, so re-running a chunk replaces
 *   its segments rather than duplicating them.
 */

const MAX_TEXT_LENGTH = 10_000;

function toUs(seconds: number, chunk: TimeRange): number {
  const us = chunk.startUs + Math.round(seconds * 1_000_000);
  return Math.min(Math.max(us, chunk.startUs), chunk.endUs);
}

/** True for C0 control characters other than tab, newline, and carriage return, and DEL. */
function isControl(code: number): boolean {
  return (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f;
}

function cleanText(text: string): string {
  // Drop control characters and collapse whitespace; provider text is untrusted.
  const printable = Array.from(text)
    .filter((char) => !isControl(char.codePointAt(0) ?? 0))
    .join("");
  return printable.replace(/\s+/g, " ").trim().slice(0, MAX_TEXT_LENGTH);
}

export function normalizeProviderResult(
  raw: unknown,
  chunk: TimeRange,
  idPrefix: string,
): TranscriptSegmentV1[] {
  const parsed = ProviderTranscriptionResultSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TranscriptionError(
      TRANSCRIPTION_ERROR_CODES.invalidOutput,
      "The transcription service returned a result OpenCut could not read.",
      true,
    );
  }
  const segments: TranscriptSegmentV1[] = [];
  const ordered = [...parsed.data.segments].sort((a, b) => a.start - b.start || a.end - b.end);
  // Everything is kept in time order: nothing starts before the previous item ended.
  let cursorUs = chunk.startUs;
  for (const segment of ordered) {
    const segmentId = `${idPrefix}-s${String(segments.length)}`;
    const words: TranscriptWordV1[] = [];
    let wordCursorUs = cursorUs;
    for (const word of [...(segment.words ?? [])].sort((a, b) => a.start - b.start)) {
      const text = cleanText(word.text);
      const startUs = Math.max(toUs(word.start, chunk), wordCursorUs);
      const endUs = toUs(word.end, chunk);
      if (text.length === 0 || endUs <= startUs) continue;
      words.push({
        id: `${segmentId}-w${String(words.length)}`,
        text,
        startUs,
        endUs,
        confidence: word.confidence ?? null,
      });
      wordCursorUs = endUs;
    }
    const first = words[0];
    const last = words.at(-1);
    // With words, the segment spans exactly its words; otherwise the provider's times.
    const startUs = first?.startUs ?? Math.max(toUs(segment.start, chunk), cursorUs);
    const endUs = last?.endUs ?? toUs(segment.end, chunk);
    const text = cleanText(segment.text) || words.map((word) => word.text).join(" ");
    if (text.length === 0 || endUs <= startUs) continue;
    segments.push({ id: segmentId, text, startUs, endUs, words });
    cursorUs = endUs;
  }
  return segments;
}
