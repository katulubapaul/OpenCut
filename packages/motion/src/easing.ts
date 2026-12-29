/*
 * Easing curves. Each maps progress 0..1 to eased progress, with ease(0) = 0 and
 * ease(1) = 1 exactly, so an animation always lands on its end value. Back, elastic and
 * bounce overshoot in between, which is the point of them.
 */

export const EASINGS = [
  "linear",
  "ease_in",
  "ease_out",
  "ease_in_out",
  "back",
  "elastic",
  "bounce",
  "step",
] as const;

export type Easing = (typeof EASINGS)[number];

function bounceOut(t: number): number {
  const n = 7.5625;
  const d = 2.75;
  if (t < 1 / d) return n * t * t;
  if (t < 2 / d) {
    const u = t - 1.5 / d;
    return n * u * u + 0.75;
  }
  if (t < 2.5 / d) {
    const u = t - 2.25 / d;
    return n * u * u + 0.9375;
  }
  const u = t - 2.625 / d;
  return n * u * u + 0.984375;
}

/** Eased progress for `t` in 0..1 (values outside are clamped). */
export function ease(easing: Easing, t: number): number {
  if (!(t > 0)) return 0;
  if (t >= 1) return 1;
  switch (easing) {
    case "linear":
      return t;
    case "ease_in":
      return t * t * t;
    case "ease_out":
      return 1 - (1 - t) ** 3;
    case "ease_in_out":
      return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
    case "back": {
      const c1 = 1.70158;
      const c3 = c1 + 1;
      return 1 + c3 * (t - 1) ** 3 + c1 * (t - 1) ** 2;
    }
    case "elastic":
      return 2 ** (-10 * t) * Math.sin((t * 10 - 0.75) * ((2 * Math.PI) / 3)) + 1;
    case "bounce":
      return bounceOut(t);
    case "step":
      return 0;
  }
}

export const EASING_NAMES: Readonly<Record<Easing, string>> = {
  linear: "Linear",
  ease_in: "Ease in",
  ease_out: "Ease out",
  ease_in_out: "Ease in and out",
  back: "Back",
  elastic: "Elastic",
  bounce: "Bounce",
  step: "Step",
};
