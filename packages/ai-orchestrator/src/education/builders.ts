import type { PlanSuggestionV1, TimeRange } from "@opencut/contracts";

import type { PlanningContext } from "../planning/context.js";
import type { DraftItem } from "../planning/draft.js";
import { subtractRanges } from "../transcription/ranges.js";

/*
 * Education Edit proposal builders (Requirement 4.2). Each builder reads the same minimal
 * planning context a provider sees, uses no network, and returns draft items with a plain
 * summary and reason, in Timeline microseconds. The Edit Plan compiler validates them
 * like any provider draft, and nothing changes until the Creator approves an item.
 *
 * Removal ranges from different builders never overlap: filler words come first, then
 * long pauses, then short pauses, each minus what the earlier builders already claim.
 */

export interface EducationOptions {
  /** Pauses at least this long are shortened. */
  readonly silenceUs: number;
  /** A shortened long pause keeps this much. */
  readonly keepSilenceUs: number;
  /** Pauses from this length up to `silenceUs` are tightened as jump cuts. */
  readonly jumpCutMinPauseUs: number;
  /** A tightened short pause keeps this much. */
  readonly keepJumpCutUs: number;
  /** Removals shorter than this are not proposed. */
  readonly minRemovalUs: number;
  readonly fillers: readonly string[];
  readonly chapterMinSpacingUs: number;
  readonly chapterMinPauseUs: number;
  readonly titleCardDurationUs: number;
  readonly emphasisCues: readonly string[];
  readonly maxEmphasis: number;
  readonly maxBRoll: number;
  readonly bRollMinSpacingUs: number;
}

export const DEFAULT_EDUCATION_OPTIONS: EducationOptions = {
  silenceUs: 1_000_000,
  keepSilenceUs: 400_000,
  jumpCutMinPauseUs: 400_000,
  keepJumpCutUs: 200_000,
  minRemovalUs: 150_000,
  fillers: ["um", "umm", "uh", "uhm", "er", "erm", "hmm"],
  chapterMinSpacingUs: 30_000_000,
  chapterMinPauseUs: 1_500_000,
  titleCardDurationUs: 3_000_000,
  emphasisCues: [
    "remember",
    "important",
    "key",
    "note",
    "always",
    "never",
    "formula",
    "definition",
  ],
  maxEmphasis: 5,
  maxBRoll: 5,
  bRollMinSpacingUs: 20_000_000,
};

interface Word {
  readonly startUs: number;
  readonly endUs: number;
  readonly text: string;
}

interface Sentence {
  readonly words: readonly Word[];
  readonly startUs: number;
  readonly endUs: number;
  /** Pause before the sentence; Infinity for the first. */
  readonly gapBeforeUs: number;
}

const SENTENCE_END = /[.?!…]["')\]]*$/;
const STOP_WORDS = new Set([
  "the",
  "and",
  "that",
  "this",
  "with",
  "from",
  "have",
  "will",
  "then",
  "than",
  "what",
  "when",
  "where",
  "which",
  "about",
  "there",
  "their",
  "they",
  "them",
  "these",
  "those",
  "your",
  "just",
  "like",
  "into",
  "over",
  "also",
  "because",
  "would",
  "could",
  "should",
  "here",
  "some",
  "very",
  "much",
  "more",
  "most",
  "been",
  "were",
  "does",
  "doing",
  "going",
  "today",
]);

function wordsOf(context: PlanningContext): Word[] {
  return context.transcript
    .map(([startUs, endUs, text]) => ({ startUs, endUs, text }))
    .filter((word) => word.endUs > word.startUs && word.text.trim().length > 0)
    .sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs);
}

function bare(text: string): string {
  return text.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "");
}

function sentencesOf(words: readonly Word[]): Sentence[] {
  const sentences: Sentence[] = [];
  let current: Word[] = [];
  const flush = () => {
    const first = current[0];
    const last = current.at(-1);
    if (first !== undefined && last !== undefined) {
      const previous = sentences.at(-1);
      sentences.push({
        words: current,
        startUs: first.startUs,
        endUs: last.endUs,
        gapBeforeUs:
          previous === undefined ? Number.POSITIVE_INFINITY : first.startUs - previous.endUs,
      });
    }
    current = [];
  };
  for (const word of words) {
    const last = current.at(-1);
    if (
      last !== undefined &&
      (SENTENCE_END.test(last.text) || word.startUs - last.endUs >= 1_500_000)
    )
      flush();
    current.push(word);
  }
  flush();
  return sentences;
}

/** Pieces of `range` inside the selection. */
function withinSelection(range: TimeRange, selection: readonly TimeRange[]): TimeRange[] {
  return selection.flatMap((selected) => {
    const startUs = Math.max(range.startUs, selected.startUs);
    const endUs = Math.min(range.endUs, selected.endUs);
    return endUs > startUs ? [{ startUs, endUs }] : [];
  });
}

function seconds(us: number): string {
  return (us / 1_000_000).toFixed(1);
}

function cleanPhrase(words: readonly Word[], max: number): string {
  const text = words
    .slice(0, max)
    .map((word) => word.text.trim())
    .join(" ")
    .replace(/[\s,;:.!?…"'()[\]-]+$/u, "")
    .replace(/^[\s"'(-]+/u, "");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

type RemoveItem = Extract<DraftItem, { op: "remove_range" }>;

function removal(range: TimeRange, summary: string, reason: string): RemoveItem {
  return { op: "remove_range", startUs: range.startUs, endUs: range.endUs, summary, reason };
}

/** Filler words: "um", "uh", and similar. */
export function buildFillerRemovals(
  context: PlanningContext,
  options: EducationOptions = DEFAULT_EDUCATION_OPTIONS,
): RemoveItem[] {
  const fillers = new Set(options.fillers);
  return wordsOf(context)
    .filter((word) => fillers.has(bare(word.text)))
    .flatMap((word) =>
      withinSelection(word, context.selection).map((range) =>
        removal(
          range,
          `Remove the filler word “${bare(word.text)}”`,
          `Filler words like “${bare(word.text)}” distract from the explanation; removing it leaves the words around it unchanged.`,
        ),
      ),
    );
}

interface Pause {
  readonly range: TimeRange;
  readonly gapUs: number;
}

function pausesOf(
  context: PlanningContext,
  minGapUs: number,
  maxGapUs: number,
  keepUs: number,
  minRemovalUs: number,
): Pause[] {
  const words = wordsOf(context);
  const pauses: Pause[] = [];
  for (let index = 1; index < words.length; index += 1) {
    const previous = words[index - 1];
    const next = words[index];
    if (previous === undefined || next === undefined) continue;
    const gapUs = next.startUs - previous.endUs;
    if (gapUs < minGapUs || gapUs >= maxGapUs) continue;
    // Keep half of `keepUs` beside each word and remove the rest of the pause.
    const keepEachSideUs = Math.floor(keepUs / 2);
    const range = {
      startUs: previous.endUs + keepEachSideUs,
      endUs: next.startUs - keepEachSideUs,
    };
    if (range.endUs - range.startUs >= minRemovalUs) pauses.push({ range, gapUs });
  }
  return pauses;
}

/** Long pauses, shortened to a natural beat. */
export function buildSilenceRemovals(
  context: PlanningContext,
  options: EducationOptions = DEFAULT_EDUCATION_OPTIONS,
): RemoveItem[] {
  return pausesOf(
    context,
    options.silenceUs,
    Number.POSITIVE_INFINITY,
    options.keepSilenceUs,
    options.minRemovalUs,
  ).flatMap((pause) =>
    withinSelection(pause.range, context.selection).map((range) =>
      removal(
        range,
        `Shorten a ${seconds(pause.gapUs)} s pause`,
        `A pause of ${seconds(pause.gapUs)} s slows the lesson; this keeps a short natural pause of ${seconds(options.keepSilenceUs)} s.`,
      ),
    ),
  );
}

/** Short pauses between words, tightened so speech flows. */
export function buildJumpCuts(
  context: PlanningContext,
  options: EducationOptions = DEFAULT_EDUCATION_OPTIONS,
): RemoveItem[] {
  return pausesOf(
    context,
    options.jumpCutMinPauseUs,
    options.silenceUs,
    options.keepJumpCutUs,
    options.minRemovalUs,
  ).flatMap((pause) =>
    withinSelection(pause.range, context.selection).map((range) =>
      removal(
        range,
        `Tighten a ${seconds(pause.gapUs)} s pause with a jump cut`,
        `Cutting the extra ${seconds(range.endUs - range.startUs)} s of a short pause makes the delivery tighter without removing any words.`,
      ),
    ),
  );
}

/**
 * All removals, without overlaps: fillers claim their time first, then long pauses, then
 * short pauses, each minus earlier claims. Sorted by time.
 */
export function buildRemovals(
  context: PlanningContext,
  kinds: { readonly fillers: boolean; readonly silence: boolean; readonly jumpCuts: boolean },
  options: EducationOptions = DEFAULT_EDUCATION_OPTIONS,
): RemoveItem[] {
  const claimed: TimeRange[] = [];
  const result: RemoveItem[] = [];
  const add = (items: readonly RemoveItem[]) => {
    for (const item of items) {
      const free = subtractRanges([{ startUs: item.startUs, endUs: item.endUs }], claimed).filter(
        (range) => range.endUs - range.startUs >= options.minRemovalUs,
      );
      for (const range of free)
        result.push({ ...item, startUs: range.startUs, endUs: range.endUs });
    }
    claimed.push(...items.map((item) => ({ startUs: item.startUs, endUs: item.endUs })));
  };
  if (kinds.fillers) add(buildFillerRemovals(context, options));
  if (kinds.silence) add(buildSilenceRemovals(context, options));
  if (kinds.jumpCuts) add(buildJumpCuts(context, options));
  return result.sort((a, b) => a.startUs - b.startUs);
}

/** Chapter markers at the first sentence and at long pauses at least 30 s apart. */
export function buildChapterMarkers(
  context: PlanningContext,
  options: EducationOptions = DEFAULT_EDUCATION_OPTIONS,
): DraftItem[] {
  const items: DraftItem[] = [];
  let lastUs = Number.NEGATIVE_INFINITY;
  for (const sentence of sentencesOf(wordsOf(context))) {
    const eligible =
      lastUs === Number.NEGATIVE_INFINITY ||
      (sentence.gapBeforeUs >= options.chapterMinPauseUs &&
        sentence.startUs - lastUs >= options.chapterMinSpacingUs);
    if (
      !eligible ||
      withinSelection({ startUs: sentence.startUs, endUs: sentence.startUs + 1 }, context.selection)
        .length === 0
    )
      continue;
    const title = cleanPhrase(sentence.words, 5);
    if (title.length === 0) continue;
    items.push({
      op: "add_chapter_marker",
      atUs: sentence.startUs,
      title,
      summary: `Add the chapter “${title}”`,
      reason:
        lastUs === Number.NEGATIVE_INFINITY
          ? "Marks where the lesson begins so viewers can jump to it."
          : "A long pause suggests a new topic; a chapter lets viewers jump here.",
    });
    lastUs = sentence.startUs;
  }
  return items;
}

/** A title card at the start of the selection, from `title` or the first sentence. */
export function buildTitleCard(
  context: PlanningContext,
  title?: string,
  options: EducationOptions = DEFAULT_EDUCATION_OPTIONS,
): DraftItem[] {
  const first = context.selection[0];
  if (first === undefined) return [];
  const text = (title ?? cleanPhrase(sentencesOf(wordsOf(context))[0]?.words ?? [], 8)).trim();
  if (text.length === 0) return [];
  const endUs = Math.min(
    first.startUs + options.titleCardDurationUs,
    first.endUs,
    context.timeline.durationUs,
  );
  if (endUs <= first.startUs) return [];
  return [
    {
      op: "add_title_card",
      startUs: first.startUs,
      endUs,
      text: text.slice(0, 200),
      summary: `Show the title “${text.slice(0, 60)}”`,
      reason: "A title card tells viewers what the lesson covers before it starts.",
    },
  ];
}

export const EDUCATION_CAPTION_STYLE = {
  fontFamily: "sans-serif" as const,
  fontSizePx: 52,
  color: "#ffffff",
  backgroundColor: "#000000",
  align: "center" as const,
};

/** One readable style for every caption on the first caption track that has captions. */
export function buildCaptionStyling(context: PlanningContext): DraftItem[] {
  const track = context.timeline.tracks.find(
    (candidate) => candidate.kind === "caption" && candidate.clips.length > 0,
  );
  if (track === undefined) return [];
  return [
    {
      op: "style_captions",
      track: track.track,
      style: { ...EDUCATION_CAPTION_STYLE },
      summary: "Make captions easier to read",
      reason: "White text on a solid dark background stays readable over any picture.",
    },
  ];
}

/** Emphasis labels where the speaker signals something important. */
export function buildEmphasis(
  context: PlanningContext,
  options: EducationOptions = DEFAULT_EDUCATION_OPTIONS,
): DraftItem[] {
  const cues = new Set(options.emphasisCues);
  const items: DraftItem[] = [];
  for (const sentence of sentencesOf(wordsOf(context))) {
    if (items.length >= options.maxEmphasis) break;
    const index = sentence.words.findIndex((word) => cues.has(bare(word.text)));
    if (index < 0) continue;
    const phrase = sentence.words.slice(index, index + 4);
    const first = phrase[0];
    const last = phrase.at(-1);
    if (first === undefined || last === undefined) continue;
    const range = { startUs: first.startUs, endUs: Math.max(last.endUs, first.startUs + 500_000) };
    if (
      range.endUs > context.timeline.durationUs ||
      withinSelection(range, context.selection)[0]?.endUs !== range.endUs
    )
      continue;
    const label = cleanPhrase(phrase, 4);
    items.push({
      op: "add_emphasis",
      startUs: range.startUs,
      endUs: range.endUs,
      label,
      summary: `Highlight “${label}”`,
      reason: `The speaker signals “${bare(first.text)}”; a label helps viewers remember it.`,
    });
  }
  return items;
}

/** Advisory searches for supporting footage during longer explanations. */
export function buildBRollSuggestions(
  context: PlanningContext,
  options: EducationOptions = DEFAULT_EDUCATION_OPTIONS,
): PlanSuggestionV1[] {
  const suggestions: PlanSuggestionV1[] = [];
  let lastUs = Number.NEGATIVE_INFINITY;
  for (const sentence of sentencesOf(wordsOf(context))) {
    if (suggestions.length >= options.maxBRoll) break;
    if (sentence.words.length < 6 || sentence.endUs - sentence.startUs < 3_000_000) continue;
    if (sentence.startUs - lastUs < options.bRollMinSpacingUs) continue;
    if (
      withinSelection({ startUs: sentence.startUs, endUs: sentence.endUs }, context.selection)[0]
        ?.endUs !== sentence.endUs
    )
      continue;
    const seen = new Set<string>();
    const terms = sentence.words
      .map((word) => bare(word.text))
      .filter(
        (word) => word.length >= 4 && !STOP_WORDS.has(word) && !seen.has(word) && seen.add(word),
      );
    const query = [...terms].sort((a, b) => b.length - a.length).slice(0, 3);
    if (query.length === 0) continue;
    const ordered = terms.filter((term) => query.includes(term)).join(" ");
    suggestions.push({
      kind: "b_roll",
      range: { startUs: sentence.startUs, endUs: sentence.endUs },
      query: ordered,
      reason: `Footage of “${ordered}” could illustrate this ${seconds(sentence.endUs - sentence.startUs)} s explanation.`,
    });
    lastUs = sentence.startUs;
  }
  return suggestions;
}
