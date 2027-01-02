import type { CardSettings } from "./cards.js";
import type { CodeSettings } from "./code.js";

/*
 * Annotations: arrows, boxes, circles, highlighter marks, spotlights, numbered step
 * badges, keyboard shortcuts (key caps such as Ctrl + Shift + P), click ripples and code
 * callouts (see code.ts) and lesson cards (see cards.ts) drawn over a lesson to point at things. Each is set by two points on the canvas (fractions of
 * its width and height): an arrow runs from the first to the second; every other shape
 * fills the rectangle between them. The Preview and the export draw them with the same
 * code.
 */

export const ANNOTATION_SHAPES = [
  "arrow",
  "box",
  "circle",
  "highlight",
  "spotlight",
  "step",
  "keys",
  "click",
  "code",
  "card",
] as const;
export type AnnotationShape = (typeof ANNOTATION_SHAPES)[number];

/** Thickest line, in pixels of the Timeline's canvas (1920 wide in 16:9). */
export const MAX_ANNOTATION_STROKE_PX = 40;

/** How long an arrow takes to draw itself from its tail to its tip. */
export const ARROW_DRAW_US = 300_000;

/** How long key caps take to pop in, and a click's ripple to spread and fade. */
export const KEYS_POP_US = 160_000;
export const CLICK_RIPPLE_US = 600_000;

/** Longest text of a step badge, and of a keyboard shortcut. */
export const MAX_STEP_LABEL = 3;
export const MAX_KEYS_LABEL = 60;

/**
 * How far an annotation's entrance has gone `atUs` after it appears, 0 to 1: an arrow
 * drawing itself, key caps popping in, a click's ripple spreading. Other shapes: 1.
 */
export function annotationProgress(shape: AnnotationShape, atUs: number): number {
  const length =
    shape === "arrow"
      ? ARROW_DRAW_US
      : shape === "keys"
        ? KEYS_POP_US
        : shape === "click"
          ? CLICK_RIPPLE_US
          : 0;
  if (length === 0) return 1;
  const t = Math.min(1, Math.max(0, atUs / length));
  // Ease out: quick at first, then settling.
  return 1 - (1 - t) ** 3;
}

/**
 * The keys of a shortcut, in order: "Ctrl+Shift+P" and "Ctrl + Shift + P" give Ctrl,
 * Shift, P. A "+" on its own is the plus key, so "Ctrl++" gives Ctrl, +.
 */
export function keyCaps(label: string): string[] {
  const keys: string[] = [];
  for (const match of label.trim().matchAll(/\s*([^+\s][^+]*?|\+)\s*(?:\+|$)/g)) {
    const key = match[1]?.trim() ?? "";
    if (key.length > 0) keys.push(key);
  }
  return keys;
}

/**
 * The text that means a pressed shortcut, from a keyboard event: modifiers first, in the
 * order Windows and macOS show them, then the key. Null for a modifier pressed alone.
 */
export function shortcutFromKeyboard(
  event: {
    readonly key: string;
    readonly ctrlKey: boolean;
    readonly altKey: boolean;
    readonly shiftKey: boolean;
    readonly metaKey: boolean;
  },
  apple: boolean,
): string | null {
  if (
    ["Control", "Alt", "Shift", "Meta", "OS", "AltGraph", "Dead", "Unidentified"].includes(
      event.key,
    )
  ) {
    return null;
  }
  const NAMES: Readonly<Record<string, string>> = {
    " ": "Space",
    ArrowUp: "↑",
    ArrowDown: "↓",
    ArrowLeft: "←",
    ArrowRight: "→",
    Escape: "Esc",
    Delete: "Del",
    PageUp: "Page Up",
    PageDown: "Page Down",
  };
  const key = NAMES[event.key] ?? (event.key.length === 1 ? event.key.toUpperCase() : event.key);
  const keys = apple
    ? [
        event.ctrlKey ? "Control" : "",
        event.altKey ? "Option" : "",
        event.shiftKey ? "Shift" : "",
        event.metaKey ? "Cmd" : "",
      ]
    : [
        event.ctrlKey ? "Ctrl" : "",
        event.metaKey ? "Win" : "",
        event.altKey ? "Alt" : "",
        event.shiftKey ? "Shift" : "",
      ];
  return [...keys.filter((item) => item.length > 0), key].join(" + ");
}

/** The rectangle between the two points, as fractions of the canvas. */
export function annotationBox(points: {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}): { x: number; y: number; width: number; height: number } {
  const x = Math.min(points.x1, points.x2);
  const y = Math.min(points.y1, points.y2);
  return { x, y, width: Math.abs(points.x2 - points.x1), height: Math.abs(points.y2 - points.y1) };
}

/** An annotation's own settings, without the `type` it has as a Clip's content. */
export interface AnnotationSettings {
  readonly shape: AnnotationShape;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly color: string;
  readonly strokeWidthPx: number;
  readonly label: string;
  /** A code callout's code (only for the "code" shape). */
  readonly code?: CodeSettings | undefined;
  /** A lesson card's text (only for the "card" shape, see cards.ts). */
  readonly card?: CardSettings | undefined;
}

export function annotationSettings(content: AnnotationSettings): AnnotationSettings {
  const { shape, x1, y1, x2, y2, color, strokeWidthPx, label, code, card } = content;
  return {
    shape,
    x1,
    y1,
    x2,
    y2,
    color,
    strokeWidthPx,
    label,
    ...(code === undefined ? {} : { code }),
    ...(card === undefined ? {} : { card }),
  };
}
