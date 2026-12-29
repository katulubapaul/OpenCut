import type {
  ClipAnimationV1,
  ClipV1,
  EditCommandV1,
  KeyframeV1,
  VisualTransform,
} from "@opencut/contracts";
import { keyframeValue } from "@opencut/motion";

/*
 * Editing a Clip's animation (Requirement 7): Keyframes at a time in the Clip, and how a
 * placement change made on the Preview becomes Keyframes for the properties that are
 * already keyframed, so the overlay stays where the Creator put it at that moment.
 */

export const EMPTY_ANIMATION: ClipAnimationV1 = {
  in: null,
  out: null,
  emphasis: null,
  keyframes: [],
};

export type KeyframeProperty = KeyframeV1["property"];

/** True when an animation does nothing, so the Clip can store none. */
export function isEmptyAnimation(animation: ClipAnimationV1): boolean {
  return (
    animation.in === null &&
    animation.out === null &&
    animation.emphasis === null &&
    animation.keyframes.length === 0
  );
}

/** The animation with a Keyframe set: one at the same time and property is replaced. */
export function withKeyframe(
  animation: ClipAnimationV1 | null,
  keyframe: KeyframeV1,
): ClipAnimationV1 {
  const base = animation ?? EMPTY_ANIMATION;
  const others = base.keyframes.filter(
    (item) => !(item.atUs === keyframe.atUs && item.property === keyframe.property),
  );
  return {
    ...base,
    keyframes: [...others, keyframe].sort(
      (a, b) => a.atUs - b.atUs || a.property.localeCompare(b.property),
    ),
  };
}

/** The value of a property in a Clip at `atUs` from its start: Keyframes, else the base. */
export function baseValue(property: KeyframeProperty, transform: VisualTransform, opacity: number) {
  switch (property) {
    case "x":
      return transform.x;
    case "y":
      return transform.y;
    case "scale":
      return transform.scale;
    case "rotation":
      return transform.rotationDeg;
    case "opacity":
      return opacity;
  }
}

export function valueAt(
  clip: Pick<ClipV1, "animation" | "opacity">,
  transform: VisualTransform,
  property: KeyframeProperty,
  atUs: number,
): number {
  return keyframeValue(
    clip.animation?.keyframes ?? [],
    property,
    atUs,
    baseValue(property, transform, clip.opacity ?? 1),
  );
}

/** The transform with keyframed position, scale, and rotation at `atUs` (no In or Out). */
export function keyframedTransform(
  clip: Pick<ClipV1, "animation" | "opacity">,
  transform: VisualTransform,
  atUs: number,
): VisualTransform {
  return {
    ...transform,
    x: valueAt(clip, transform, "x", atUs),
    y: valueAt(clip, transform, "y", atUs),
    scale: valueAt(clip, transform, "scale", atUs),
    rotationDeg: valueAt(clip, transform, "rotation", atUs),
  };
}

const PLACEMENT: readonly [KeyframeProperty, keyof VisualTransform][] = [
  ["x", "x"],
  ["y", "y"],
  ["scale", "scale"],
  ["rotation", "rotationDeg"],
];

/**
 * A new placement made at `atUs` in the Clip. Properties with Keyframes get a Keyframe
 * there (so the overlay is where it was put at that moment); the others change the
 * Clip's own transform. `animation` is undefined when it does not change.
 */
export function placementAt(
  clip: Pick<ClipV1, "animation" | "opacity" | "transform">,
  base: VisualTransform,
  placed: VisualTransform,
  atUs: number,
): { transform: VisualTransform; animation: ClipAnimationV1 | undefined } {
  let animation = clip.animation ?? null;
  let changed = false;
  let transform: VisualTransform = { ...placed };
  for (const [property, key] of PLACEMENT) {
    const keyed = (animation?.keyframes ?? []).some((item) => item.property === property);
    if (!keyed) continue;
    // Keyframed: the base stays, and the new value becomes a Keyframe at this time.
    transform = { ...transform, [key]: base[key] };
    const now = valueAt({ ...clip, animation }, base, property, atUs);
    if (Math.abs(now - (placed[key] as number)) > 1e-9) {
      const existing = animation?.keyframes.find(
        (item) => item.atUs === atUs && item.property === property,
      );
      animation = withKeyframe(animation, {
        atUs,
        property,
        value: placed[key] as number,
        easing: existing?.easing ?? "ease_in_out",
      });
      changed = true;
    }
  }
  return { transform, animation: changed ? (animation ?? undefined) : undefined };
}

/** A Keyframe value as the Creator reads it. */
export function keyframeText(
  property: KeyframeProperty,
  value: number,
  canvas: { width: number; height: number },
): string {
  switch (property) {
    case "x":
      return `${String(Math.round(value * canvas.width))} px across`;
    case "y":
      return `${String(Math.round(value * canvas.height))} px down`;
    case "scale":
      return `${String(Math.round(value * 100))}% size`;
    case "rotation":
      return `${String(Math.round(value * 10) / 10)}°`;
    case "opacity":
      return `${String(Math.round(value * 100))}% opacity`;
  }
}

export const KEYFRAME_NAMES: Readonly<Record<KeyframeProperty, string>> = {
  x: "Across",
  y: "Down",
  scale: "Size",
  rotation: "Rotation",
  opacity: "Opacity",
};

/**
 * The edits that place an overlay at `placed` (and `opacity`) at `atUs` in the Clip: a
 * transform change, a Keyframe change, or both, as placementAt splits them.
 */
export function placementCommands(
  variantId: string,
  ref: { trackId: string; clipId: string },
  clip: Pick<ClipV1, "animation" | "opacity" | "transform">,
  base: VisualTransform,
  placed: VisualTransform,
  opacity: number,
  atUs: number,
): EditCommandV1[] {
  const result = placementAt(clip, base, placed, atUs);
  const commands: EditCommandV1[] = [];
  if (
    JSON.stringify(result.transform) !== JSON.stringify(base) ||
    opacity !== (clip.opacity ?? 1)
  ) {
    commands.push({
      type: "set_clip_transform",
      variantId,
      trackId: ref.trackId,
      clipId: ref.clipId,
      transform: result.transform,
      opacity,
    });
  }
  if (result.animation !== undefined) {
    commands.push({
      type: "set_clip_animation",
      variantId,
      trackId: ref.trackId,
      clipId: ref.clipId,
      animation: result.animation,
    });
  }
  return commands;
}
