/*
 * Zoom regions: a Zoom clip enlarges part of the picture below it, so small text, code or
 * menus in a screen recording can be read. It eases in from the whole frame at its start,
 * holds, and eases back out at its end. The Preview and the export both use `zoomViewAt`,
 * so they show the same part of the frame at every moment.
 */

/** Largest zoom: four times as large. */
export const MAX_ZOOM_SCALE = 4;
/** Smallest zoom that is still visibly a zoom. */
export const MIN_ZOOM_SCALE = 1.1;
/** Longest ease in (and out). */
export const MAX_ZOOM_RAMP_US = 5_000_000;

export interface ZoomSettings {
  /** The point to zoom towards, as fractions of the canvas from the top-left corner. */
  readonly center: { readonly x: number; readonly y: number };
  /** How many times larger the zoomed part is shown. */
  readonly scale: number;
  /** How long the zoom takes to ease in at the start, and out at the end. */
  readonly rampUs: number;
}

/** The part of the canvas shown, as fractions of its width and height. */
export interface ZoomView {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Ease in and out (cubic): slow at both ends, so the zoom does not jolt. */
export function easeZoom(progress: number): number {
  const t = Math.min(1, Math.max(0, progress));
  return t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2;
}

/**
 * The part of the canvas shown `atUs` after a Zoom clip of `durationUs` starts. The ease
 * in and out are at most half the clip each. The view never leaves the canvas: near an
 * edge, the zoom moves its centre inwards instead of showing black.
 */
export function zoomViewAt(settings: ZoomSettings, atUs: number, durationUs: number): ZoomView {
  const ramp = Math.min(Math.max(0, settings.rampUs), durationUs / 2);
  let amount = 1;
  if (ramp > 0) {
    if (atUs < ramp) amount = easeZoom(atUs / ramp);
    else if (atUs > durationUs - ramp) amount = easeZoom((durationUs - atUs) / ramp);
  }
  const scale = 1 + (settings.scale - 1) * amount;
  const size = 1 / scale;
  const half = size / 2;
  const clamp = (value: number) => Math.min(1 - half, Math.max(half, value));
  const cx = clamp(0.5 + (settings.center.x - 0.5) * amount);
  const cy = clamp(0.5 + (settings.center.y - 0.5) * amount);
  return { x: cx - half, y: cy - half, width: size, height: size };
}
