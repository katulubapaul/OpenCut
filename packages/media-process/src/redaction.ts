import { pathToFileURL } from "node:url";

import type { RedactionRoot } from "./paths.js";

export const REDACTED_PATH = "<path>";
export const REDACTED_VALUE = "<redacted>";

/** Maximum characters of redacted stderr returned to callers. */
export const DIAGNOSTIC_TAIL_CHARACTERS = 4_000;

export interface RedactionContext {
  /** Known roots. Paths beneath them are shown relative to the root's label. */
  readonly roots: readonly RedactionRoot[];
  /** Literal values to remove, such as environment values and executable paths. */
  readonly values: readonly string[];
  readonly platform: NodeJS.Platform;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function replaceLiteral(
  text: string,
  literal: string,
  replacement: string,
  caseInsensitive: boolean,
): string {
  if (literal.length === 0) {
    return text;
  }
  return text.replace(
    new RegExp(escapeRegExp(literal), caseInsensitive ? "gi" : "g"),
    () => replacement,
  );
}

function rootVariants(root: string, platform: NodeJS.Platform): string[] {
  const trimmed = root.replace(/[\\/]+$/, "");
  const variants = new Set<string>([trimmed]);
  if (platform === "win32") {
    variants.add(trimmed.replace(/\\/g, "/"));
  }
  try {
    variants.add(pathToFileURL(trimmed).href);
  } catch {
    // A root that cannot form a file URL is still redacted by its plain variants.
  }
  return [...variants].sort((left, right) => right.length - left.length);
}

/** Control characters other than tab and newline, including ANSI escape introducers. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /\u001b\[[0-9;?]*[ -/]*[@-~]|[\u0000-\u0008\u000b-\u001f\u007f]/g;

/**
 * Windows drive or UNC paths. Spaces are allowed because Windows paths often contain them;
 * the match stops at quotes, a colon after the drive, or the end of a line.
 */
const WINDOWS_ABSOLUTE_PATH = /(?:\b[A-Za-z]:[\\/]|\\\\[^\\/\s]+[\\/])[^\r\n'"<>|*?:]*/g;

/**
 * POSIX absolute paths. The look-behind skips ratios such as `30000/1001`, `N/A`, and
 * label-relative paths such as `<project>/proxies`.
 */
const POSIX_ABSOLUTE_PATH = /(?<![\w.>~\-/])\/(?:[^\s'"<>:]+)/g;

/**
 * Removes secrets and absolute paths from tool output. Paths inside known roots are kept
 * relative to the root label (for example `<project>\proxies\a.mp4`); all other absolute
 * paths become `<path>`; known literal values become `<redacted>`.
 */
export function redactDiagnosticText(text: string, context: RedactionContext): string {
  const caseInsensitive = context.platform === "win32";
  let result = text.replace(CONTROL_CHARACTERS, "");

  const roots = context.roots
    .flatMap((root) =>
      rootVariants(root.path, context.platform).map((variant) => ({ variant, label: root.label })),
    )
    .sort((left, right) => right.variant.length - left.variant.length);
  for (const { variant, label } of roots) {
    result = replaceLiteral(result, variant, label, caseInsensitive);
  }

  const values = [...context.values].sort((left, right) => right.length - left.length);
  for (const value of values) {
    result = replaceLiteral(result, value, REDACTED_VALUE, caseInsensitive);
  }

  result = result.replace(WINDOWS_ABSOLUTE_PATH, REDACTED_PATH);
  result = result.replace(POSIX_ABSOLUTE_PATH, REDACTED_PATH);
  return result;
}

/** Keeps the last characters of already-redacted text, starting on a line boundary. */
export function diagnosticTail(
  text: string,
  maxCharacters = DIAGNOSTIC_TAIL_CHARACTERS,
): { readonly text: string; readonly truncated: boolean } {
  const trimmed = text.trimEnd();
  if (trimmed.length <= maxCharacters) {
    return { text: trimmed, truncated: false };
  }
  const tail = trimmed.slice(trimmed.length - maxCharacters);
  const newline = tail.indexOf("\n");
  return { text: newline >= 0 ? tail.slice(newline + 1) : tail, truncated: true };
}
