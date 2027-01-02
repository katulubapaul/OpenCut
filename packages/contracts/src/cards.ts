/*
 * Lesson cards: full-screen cards that pause a lesson for the viewer. A "Pause and try"
 * card gives a task and counts down; a quiz card asks a question with up to six answers
 * and shows the right one near its end; a list card shows learning goals or a recap.
 * They are annotations of the "card" shape (see annotations.ts), drawn by the same code
 * in the Preview and the export.
 */

export const CARD_KINDS = ["pause", "quiz", "list"] as const;
export type CardKind = (typeof CARD_KINDS)[number];

export const MAX_CARD_TITLE = 80;
export const MAX_CARD_ITEMS = 6;
export const MAX_CARD_ITEM = 120;

export interface CardSettings {
  readonly kind: CardKind;
  readonly title: string;
  /** The task (pause), the answers (quiz), or the points (list). */
  readonly items: string[];
  /** A quiz's right answer (its index in `items`); null for other cards. */
  readonly answer: number | null;
}

/** Longest a quiz's answer is shown at its end. */
export const QUIZ_REVEAL_US = 3_000_000;

/** What changes on a card while it shows: the countdown, and whether the answer shows. */
export interface CardState {
  /** Whole seconds left, for the countdown (pause cards); null for others. */
  readonly secondsLeft: number | null;
  /** The ring of the countdown, 1 at the start to 0 at the end. */
  readonly remaining: number;
  readonly revealed: boolean;
}

export function cardStateAt(card: CardSettings, atUs: number, durationUs: number): CardState {
  const clamped = Math.min(Math.max(0, atUs), durationUs);
  const leftUs = durationUs - clamped;
  // The answer shows for the card's last third, at most its last 3 s.
  const revealUs = Math.min(QUIZ_REVEAL_US, durationUs / 3);
  return {
    secondsLeft: card.kind === "pause" ? Math.max(0, Math.ceil(leftUs / 1_000_000)) : null,
    // In steps of a thirtieth of a second, so frames of the export repeat when still.
    remaining:
      card.kind === "pause" ? Math.round((leftUs / Math.max(1, durationUs)) * 300) / 300 : 1,
    revealed: card.kind === "quiz" && card.answer !== null && leftUs <= revealUs,
  };
}

/** The letter of answer `index`: A, B, C… */
export const answerLetter = (index: number) => String.fromCharCode(65 + index);
