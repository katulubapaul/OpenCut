import type { ClipV1, ProjectSnapshotV1, TranscriptV1 } from "@opencut/contracts";

/*
 * Caption generation (Requirement 3.4).
 *
 * Words are grouped into Caption cues in order. A new cue starts before a word when:
 * - the previous word ends a sentence (. ? !), or ends a clause (, ; :) and the cue is
 *   at least half full;
 * - the pause before the word is at least `maxGapUs`;
 * - the words are not contiguous in the source (a cut between them);
 * - adding the word would exceed `maxLines` lines of `maxCharsPerLine`;
 * - adding the word would make the cue longer than `maxDurationUs`;
 * - adding the word would make the cue read faster than `maxCharsPerSecond`, once the
 *   cue already has `minWordsPerCue` words.
 *
 * A cue starts at its first word's start and ends at its last word's end, so it never
 * extends beyond the words it shows. Text is the words joined by spaces, broken into
 * balanced lines.
 */

export interface CaptionRules {
  readonly maxCharsPerLine: number;
  readonly maxLines: number;
  readonly maxDurationUs: number;
  readonly maxGapUs: number;
  readonly maxCharsPerSecond: number;
  readonly minWordsPerCue: number;
}

export const DEFAULT_CAPTION_RULES: CaptionRules = {
  maxCharsPerLine: 42,
  maxLines: 2,
  maxDurationUs: 6_000_000,
  maxGapUs: 700_000,
  maxCharsPerSecond: 20,
  minWordsPerCue: 2,
};

export interface TimedWord {
  readonly id: string;
  readonly text: string;
  readonly startUs: number;
  readonly endUs: number;
  /** Words with different groups are never in one cue (for example across a cut). */
  readonly group?: string;
}

export interface CaptionCue {
  readonly text: string;
  readonly startUs: number;
  readonly endUs: number;
  readonly wordIds: readonly string[];
}

const SENTENCE_END = /[.?!…]["')\]]*$/;
const CLAUSE_END = /[,;:]["')\]]*$/;

/**
 * Breaks words into at most `maxLines` lines, balancing line lengths. Lines may exceed
 * `maxCharsPerLine` only when a single word is longer.
 */
export function layoutCaptionLines(
  words: readonly string[],
  maxCharsPerLine: number,
  maxLines: number,
): string {
  const text = words.join(" ");
  if (text.length <= maxCharsPerLine || maxLines <= 1 || words.length < 2) return text;
  // Two lines: choose the split that minimizes the longer line.
  let best = text;
  let bestLongest = Number.POSITIVE_INFINITY;
  for (let split = 1; split < words.length; split += 1) {
    const first = words.slice(0, split).join(" ");
    const second = words.slice(split).join(" ");
    const longest = Math.max(first.length, second.length);
    if (longest < bestLongest) {
      bestLongest = longest;
      best = `${first}\n${second}`;
    }
  }
  return best;
}

function fitsLines(words: readonly string[], rules: CaptionRules): boolean {
  const lines = layoutCaptionLines(words, rules.maxCharsPerLine, rules.maxLines).split("\n");
  return (
    lines.length <= rules.maxLines &&
    lines.every((line) => line.length <= rules.maxCharsPerLine || !line.includes(" "))
  );
}

/** Groups ordered, non-overlapping words into cues. */
export function groupCaptionCues(
  words: readonly TimedWord[],
  rules: CaptionRules = DEFAULT_CAPTION_RULES,
): CaptionCue[] {
  const ordered = [...words]
    .filter((word) => word.endUs > word.startUs && word.text.trim().length > 0)
    .sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs);
  const cues: CaptionCue[] = [];
  let current: TimedWord[] = [];

  const flush = () => {
    const first = current[0];
    const last = current.at(-1);
    if (first !== undefined && last !== undefined) {
      cues.push({
        text: layoutCaptionLines(
          current.map((word) => word.text.trim()),
          rules.maxCharsPerLine,
          rules.maxLines,
        ),
        startUs: first.startUs,
        endUs: last.endUs,
        wordIds: current.map((word) => word.id),
      });
    }
    current = [];
  };

  for (const word of ordered) {
    const previous = current.at(-1);
    const first = current[0];
    if (previous !== undefined && first !== undefined) {
      const texts = [...current, word].map((item) => item.text.trim());
      const chars = texts.join(" ").length;
      const durationUs = word.endUs - first.startUs;
      const capacity = rules.maxCharsPerLine * rules.maxLines;
      const breakBefore =
        SENTENCE_END.test(previous.text) ||
        (CLAUSE_END.test(previous.text) && chars - word.text.length > capacity / 2) ||
        word.startUs - previous.endUs >= rules.maxGapUs ||
        word.startUs < previous.endUs ||
        (word.group ?? "") !== (previous.group ?? "") ||
        !fitsLines(texts, rules) ||
        durationUs > rules.maxDurationUs ||
        (current.length >= rules.minWordsPerCue &&
          (chars * 1_000_000) / Math.max(1, durationUs) > rules.maxCharsPerSecond);
      if (breakBefore) flush();
    }
    current.push(word);
  }
  flush();
  return cues;
}

export interface GenerateCaptionsOptions {
  readonly variantId?: string;
  readonly rules?: CaptionRules;
  readonly style: Extract<NonNullable<ClipV1["generatedContent"]>, { type: "caption" }>["style"];
  /** Clip IDs are `${idPrefix}-${index}`. */
  readonly idPrefix: string;
}

/**
 * Words of a Transcript placed on the Timeline: each word fully inside a Clip of the
 * Transcript's asset, at that Clip's position. A word shown by a video Clip and its
 * linked audio Clip at the same time appears once.
 */
export function transcriptWordsOnTimeline(
  snapshot: ProjectSnapshotV1,
  transcript: TranscriptV1,
  variantId: string = snapshot.activeVariantId,
): TimedWord[] {
  const variant = snapshot.variants[variantId];
  if (variant === undefined) return [];
  const placed = new Map<string, TimedWord>();
  for (const track of variant.tracks) {
    for (const clip of track.clips) {
      if (clip.assetId !== transcript.assetId) continue;
      const sourceEnd = clip.sourceStartUs + clip.sourceDurationUs;
      const at = (sourceUs: number) =>
        clip.timelineStartUs +
        Math.floor(
          ((sourceUs - clip.sourceStartUs) * clip.timelineDurationUs) / clip.sourceDurationUs,
        );
      for (const segment of transcript.segments) {
        if (segment.endUs <= clip.sourceStartUs || segment.startUs >= sourceEnd) continue;
        for (const word of segment.words) {
          if (word.startUs < clip.sourceStartUs || word.endUs > sourceEnd) continue;
          const startUs = at(word.startUs);
          const endUs = Math.min(clip.timelineStartUs + clip.timelineDurationUs, at(word.endUs));
          if (endUs <= startUs) continue;
          const key = `${String(startUs)}:${String(endUs)}:${word.id}`;
          // The group is the source-to-timeline offset: words of one continuous stretch
          // of source share it, and a cut changes it.
          placed.set(key, {
            id: word.id,
            text: word.text,
            startUs,
            endUs,
            group: `${String(clip.timelineStartUs - clip.sourceStartUs)}`,
          });
        }
      }
    }
  }
  return [...placed.values()].sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs);
}

/** Caption Clips for a Transcript on the current Timeline. Never changes the snapshot. */
export function generateCaptionClips(
  snapshot: ProjectSnapshotV1,
  transcriptId: string,
  options: GenerateCaptionsOptions,
): ClipV1[] {
  const transcript = snapshot.transcripts[transcriptId];
  if (transcript === undefined) return [];
  const variantId = options.variantId ?? snapshot.activeVariantId;
  const durationUs = snapshot.variants[variantId]?.durationUs ?? 0;
  const words = transcriptWordsOnTimeline(snapshot, transcript, variantId);
  let previousEndUs = 0;
  return groupCaptionCues(words, options.rules ?? DEFAULT_CAPTION_RULES).flatMap((cue, index) => {
    const endUs = Math.min(cue.endUs, durationUs);
    // A caption Track shows one caption at a time. Overlaps only arise when the same
    // media plays twice at once; the earlier caption is kept.
    if (endUs <= cue.startUs || cue.startUs < previousEndUs) return [];
    previousEndUs = endUs;
    const length = endUs - cue.startUs;
    return [
      {
        id: `${options.idPrefix}-${String(index)}`,
        assetId: null,
        timelineStartUs: cue.startUs,
        timelineDurationUs: length,
        sourceStartUs: 0,
        sourceDurationUs: length,
        transform: null,
        gain: null,
        generatedContent: { type: "caption", text: cue.text, style: { ...options.style } },
      },
    ];
  });
}
