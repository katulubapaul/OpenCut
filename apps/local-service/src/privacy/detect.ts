import type { PrivacyKind } from "@opencut/contracts";

/*
 * What looks private in a line of text read from the screen: email addresses, API keys
 * and tokens (by their known prefixes, or a long value after "key", "token", "secret" or
 * "password"), payment card numbers (which pass the Luhn check), and phone numbers
 * written in international or (area) form. OCR joins and splits words unpredictably, so
 * lines are matched as a whole and each match is mapped back to the words it covers.
 *
 * It errs on the side of finding: a blur that is not needed is easy to delete, a key
 * shown in a published video is not.
 */

export interface OcrWord {
  readonly text: string;
  /** Pixels of the frame. */
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

export interface LineFinding {
  readonly kind: PrivacyKind;
  readonly text: string;
  readonly box: { x0: number; y0: number; x1: number; y1: number };
}

interface Pattern {
  readonly kind: PrivacyKind;
  readonly regex: RegExp;
  /** Which capture group is the private part (0: the whole match). */
  readonly group?: number;
  readonly accept?: (text: string) => boolean;
}

/** Luhn's checksum, which every payment card number passes. */
export function passesLuhn(digits: string): boolean {
  let sum = 0;
  for (let index = 0; index < digits.length; index += 1) {
    let digit = Number(digits[digits.length - 1 - index]);
    if (index % 2 === 1) {
      digit *= 2;
      if (digit > 9) digit -= 9;
    }
    sum += digit;
  }
  return digits.length >= 13 && sum % 10 === 0;
}

/** Whether a value has a mix of letters and digits, as generated secrets do. */
const looksGenerated = (value: string) =>
  value.length >= 12 && /[0-9]/.test(value) && /[A-Za-z]/.test(value);

const PATTERNS: readonly Pattern[] = [
  { kind: "email", regex: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g },
  {
    kind: "api_key",
    regex:
      /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|A(?:KIA|SIA)[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{30,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g,
  },
  {
    // A long value after a word that names a secret: api_key = ..., "token": "...".
    kind: "api_key",
    regex:
      /\b[\w-]*(?:key|token|secret|credential|auth)[\w-]*["']?\s*[:=]\s*["']?([A-Za-z0-9_\-+/.=]{12,})/gi,
    group: 1,
    accept: looksGenerated,
  },
  {
    kind: "password",
    // Also DB_PASSWORD=..., "user_pwd": "...".
    regex: /\b[\w-]*(?:password|passwd|pwd|passcode|pin)["']?\s*[:=]\s*["']?([^\s"',;]{4,})/gi,
    group: 1,
    // Dots or stars are already hidden.
    accept: (value) => !/^[•*●·.]+$/.test(value),
  },
  {
    kind: "card_number",
    regex: /\b\d(?:[ -]?\d){12,18}\b/g,
    accept: (value) => passesLuhn(value.replace(/\D/g, "")),
  },
  {
    kind: "phone",
    regex:
      /(?:\+\d{1,3}[\s.-]?)(?:\(?\d{1,4}\)?[\s.-]?){2,4}\d{2,4}\b|\(\d{3}\)\s?\d{3}[\s.-]\d{4}\b/g,
    accept: (value) => value.replace(/\D/g, "").length >= 9,
  },
];

/**
 * The private parts of one OCR line, with the box of the words they cover. `words` are
 * the line's words in order; the line's text is taken as the words joined by spaces.
 */
export function findInLine(words: readonly OcrWord[]): LineFinding[] {
  const spans: { start: number; end: number; word: OcrWord }[] = [];
  let text = "";
  for (const word of words) {
    if (text.length > 0) text += " ";
    spans.push({ start: text.length, end: text.length + word.text.length, word });
    text += word.text;
  }
  const findings: LineFinding[] = [];
  const claimed: [number, number][] = [];
  for (const pattern of PATTERNS) {
    for (const match of text.matchAll(pattern.regex)) {
      const group = pattern.group ?? 0;
      const value = match[group];
      if (value === undefined || match.index === undefined) continue;
      if (pattern.accept !== undefined && !pattern.accept(value)) continue;
      const start = match.index + (group === 0 ? 0 : match[0].lastIndexOf(value));
      const end = start + value.length;
      // A card number is not also a phone number, a key is not also an email.
      if (claimed.some(([from, to]) => start < to && from < end)) continue;
      const covered = spans.filter((span) => span.start < end && span.end > start);
      if (covered.length === 0) continue;
      claimed.push([start, end]);
      // Only the part of the first and last word that is private, in proportion.
      const first = covered[0]!;
      const last = covered.at(-1)!;
      const part = (span: (typeof spans)[number], at: number) =>
        span.word.x0 +
        ((span.word.x1 - span.word.x0) *
          Math.min(Math.max(at - span.start, 0), span.end - span.start)) /
          Math.max(1, span.end - span.start);
      findings.push({
        kind: pattern.kind,
        text: value,
        box: {
          x0: Math.floor(part(first, start)),
          x1: Math.ceil(part(last, end)),
          y0: Math.min(...covered.map((span) => span.word.y0)),
          y1: Math.max(...covered.map((span) => span.word.y1)),
        },
      });
    }
  }
  return findings;
}

/** "sk-proj-Ab3d…tUv": enough to recognise, not enough to use. */
export function maskPreview(text: string): string {
  if (text.length <= 6) return "•".repeat(text.length);
  const keep = Math.min(4, Math.floor(text.length / 5));
  const at = text.indexOf("@");
  if (at > 0) return `${text.slice(0, Math.min(2, at))}…@${text.slice(at + 1)}`.slice(0, 80);
  return `${text.slice(0, keep)}…${text.slice(-keep)}`;
}
