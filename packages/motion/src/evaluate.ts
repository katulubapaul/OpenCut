import { ease, type Easing } from "./easing.js";
import {
  emphasisDelta,
  entranceDelta,
  REST,
  type EmphasisPreset,
  type EntrancePreset,
  type MotionDelta,
  type Reveal,
} from "./presets.js";

/*
 * The motion evaluator: the state of an animated overlay at a time in its Clip. The
 * Preview and the Render Worker both call `evaluateMotion` for every frame, so they see
 * the same values. It is pure: the same inputs always give the same result.
 *
 * Order: Keyframes set the base values; In, Out, and Emphasis then change them.
 */

export const KEYFRAME_PROPERTIES = ["x", "y", "scale", "rotation", "opacity"] as const;
export type KeyframeProperty = (typeof KEYFRAME_PROPERTIES)[number];

export interface Keyframe {
  /** Time from the Clip's start. */
  readonly atUs: number;
  readonly property: KeyframeProperty;
  readonly value: number;
  /** Curve towards the next Keyframe of the same property. */
  readonly easing: Easing;
}

export interface EntranceAnimation {
  readonly preset: EntrancePreset;
  readonly durationUs: number;
  readonly easing: Easing;
}

export interface EmphasisAnimation {
  readonly preset: EmphasisPreset;
  readonly periodUs: number;
  /** 0..1 */
  readonly strength: number;
}

export interface ClipAnimation {
  readonly in: EntranceAnimation | null;
  readonly out: EntranceAnimation | null;
  readonly emphasis: EmphasisAnimation | null;
  readonly keyframes: readonly Keyframe[];
}

/** The overlay's resting values, from its Clip. */
export interface BaseState {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
  readonly rotationDeg: number;
  readonly opacity: number;
}

export interface MotionState extends BaseState {
  readonly blurPx: number;
  /** 0..1 strength of the glow. */
  readonly glow: number;
  readonly reveal: Reveal;
}

/** How long Emphasis takes to fade in and out at its edges, at most. */
const EMPHASIS_EDGE_US = 150_000;

/** Value of one property at a time from its Keyframes, or the base when it has none. */
export function keyframeValue(
  keyframes: readonly Keyframe[],
  property: KeyframeProperty,
  timeUs: number,
  base: number,
): number {
  const own = keyframes
    .filter((keyframe) => keyframe.property === property)
    .sort((a, b) => a.atUs - b.atUs);
  const first = own[0];
  if (first === undefined) return base;
  if (timeUs <= first.atUs) return first.value;
  for (let index = 1; index < own.length; index += 1) {
    const next = own[index];
    const previous = own[index - 1];
    if (next === undefined || previous === undefined) continue;
    if (timeUs < next.atUs) {
      const span = next.atUs - previous.atUs;
      const u = span <= 0 ? 1 : (timeUs - previous.atUs) / span;
      return previous.value + (next.value - previous.value) * ease(previous.easing, u);
    }
  }
  return own.at(-1)?.value ?? base;
}

/**
 * In and Out durations that fit in the Clip. When they would overlap, both shrink in
 * proportion so that In ends where Out begins.
 */
export function fittedEntrances(
  durationUs: number,
  animation: Pick<ClipAnimation, "in" | "out">,
): { inUs: number; outUs: number } {
  const inUs = Math.max(0, animation.in?.durationUs ?? 0);
  const outUs = Math.max(0, animation.out?.durationUs ?? 0);
  const total = inUs + outUs;
  if (total <= durationUs || total === 0) return { inUs, outUs };
  const scale = durationUs / total;
  return { inUs: Math.floor(inUs * scale), outUs: Math.floor(outUs * scale) };
}

function combine(a: MotionDelta, b: MotionDelta): MotionDelta {
  return {
    dx: a.dx + b.dx,
    dy: a.dy + b.dy,
    scale: a.scale * b.scale,
    rotationDeg: a.rotationDeg + b.rotationDeg,
    opacity: a.opacity * b.opacity,
    blurPx: Math.max(a.blurPx, b.blurPx),
    glow: Math.max(a.glow, b.glow),
    reveal:
      a.reveal.kind === "none"
        ? b.reveal
        : b.reveal.kind === "none"
          ? a.reveal
          : a.reveal.kind === b.reveal.kind
            ? { kind: a.reveal.kind, progress: Math.min(a.reveal.progress, b.reveal.progress) }
            : b.reveal,
  };
}

/** The animation's change at a time, without Keyframes. */
export function motionDelta(
  durationUs: number,
  timeUs: number,
  animation: ClipAnimation | null,
): MotionDelta {
  if (animation === null) return REST;
  const t = Math.min(Math.max(0, timeUs), durationUs);
  const { inUs, outUs } = fittedEntrances(durationUs, animation);
  let delta = REST;

  if (animation.in !== null && inUs > 0 && t < inUs) {
    const eased = ease(animation.in.easing, t / inUs);
    delta = combine(delta, entranceDelta(animation.in.preset, 1 - eased));
  }
  const outStart = durationUs - outUs;
  if (animation.out !== null && outUs > 0 && t > outStart) {
    const eased = ease(animation.out.easing, (t - outStart) / outUs);
    delta = combine(delta, entranceDelta(animation.out.preset, eased));
  }

  const emphasis = animation.emphasis;
  if (emphasis !== null && emphasis.periodUs > 0 && t >= inUs && t <= outStart) {
    const span = outStart - inUs;
    const edge = Math.min(EMPHASIS_EDGE_US, span / 2);
    const fromStart = t - inUs;
    const toEnd = outStart - t;
    const envelope = edge <= 0 ? 0 : Math.min(1, fromStart / edge, toEnd / edge);
    const smooth = envelope * envelope * (3 - 2 * envelope);
    delta = combine(
      delta,
      emphasisDelta(emphasis.preset, fromStart / emphasis.periodUs, emphasis.strength, smooth),
    );
  }
  return delta;
}

/** The overlay's state at `timeUs` from the start of its Clip. */
export function evaluateMotion(input: {
  readonly durationUs: number;
  readonly timeUs: number;
  readonly base: BaseState;
  readonly animation: ClipAnimation | null;
}): MotionState {
  const { durationUs, timeUs, base, animation } = input;
  const keyframes = animation?.keyframes ?? [];
  const value = (property: KeyframeProperty, fallback: number) =>
    keyframeValue(keyframes, property, timeUs, fallback);
  const delta = motionDelta(durationUs, timeUs, animation);
  return {
    x: value("x", base.x) + delta.dx,
    y: value("y", base.y) + delta.dy,
    scale: Math.max(0, value("scale", base.scale) * delta.scale),
    rotationDeg: value("rotation", base.rotationDeg) + delta.rotationDeg,
    opacity: Math.min(1, Math.max(0, value("opacity", base.opacity) * delta.opacity)),
    blurPx: delta.blurPx,
    glow: delta.glow,
    reveal: delta.reveal,
  };
}

/** Units of text shown by a reveal of `progress` over `total` units (letters or words). */
export function visibleUnits(progress: number, total: number): number {
  if (progress >= 1) return total;
  return Math.max(0, Math.min(total, Math.floor(progress * total + 1e-9)));
}

/**
 * One letter of a "letters rise" reveal: letters start one after another and each rises
 * into place over 40% of the animation. `offsetEm` is how far below its place it is,
 * in multiples of the font size.
 */
export function risingLetter(
  index: number,
  count: number,
  progress: number,
): { offsetEm: number; opacity: number } {
  if (progress >= 1 || count <= 0) return { offsetEm: 0, opacity: 1 };
  const window = 0.4;
  const start = count <= 1 ? 0 : (index / (count - 1)) * (1 - window);
  const local = Math.min(1, Math.max(0, (progress - start) / window));
  const eased = ease("ease_out", local);
  return { offsetEm: 0.6 * (1 - eased), opacity: eased };
}
