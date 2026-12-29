/*
 * The Transition catalogue: every Transition Kind OpenCut offers, with the name of the
 * FFmpeg `xfade` transition that exports it. This is the single definition of each
 * kind; the Preview's shaders and the Render Graph both look kinds up here.
 */

export type TransitionGroup =
  "fades" | "wipes" | "slides" | "smooth" | "shapes" | "slices" | "effects";

export interface TransitionKindInfo {
  /** Stable id stored in Projects, e.g. "wipe_left". */
  readonly id: string;
  readonly group: TransitionGroup;
  /** Name shown to the Creator. */
  readonly name: string;
  /** The FFmpeg 7 `xfade` transition that renders it. */
  readonly xfade: string;
}

export const TRANSITION_GROUPS: readonly { readonly id: TransitionGroup; readonly name: string }[] =
  [
    { id: "fades", name: "Fades" },
    { id: "wipes", name: "Wipes" },
    { id: "slides", name: "Slides" },
    { id: "smooth", name: "Smooth" },
    { id: "shapes", name: "Shapes" },
    { id: "slices", name: "Slices and wind" },
    { id: "effects", name: "Effects" },
  ];

const DIRECTIONS = [
  ["left", "Left"],
  ["right", "Right"],
  ["up", "Up"],
  ["down", "Down"],
] as const;

const CORNERS = [
  ["tl", "top left"],
  ["tr", "top right"],
  ["bl", "bottom left"],
  ["br", "bottom right"],
] as const;

function kind(id: string, group: TransitionGroup, name: string, xfade: string): TransitionKindInfo {
  return { id, group, name, xfade };
}

export const TRANSITION_KINDS: readonly TransitionKindInfo[] = Object.freeze([
  kind("fade", "fades", "Fade", "fade"),
  kind("fade_fast", "fades", "Fast fade", "fadefast"),
  kind("fade_slow", "fades", "Slow fade", "fadeslow"),
  kind("fade_black", "fades", "Fade through black", "fadeblack"),
  kind("fade_white", "fades", "Fade through white", "fadewhite"),
  kind("fade_grays", "fades", "Fade through grey", "fadegrays"),
  kind("dissolve", "fades", "Dissolve", "dissolve"),
  kind("distance", "fades", "Distance", "distance"),
  ...DIRECTIONS.map(([d, n]) => kind(`wipe_${d}`, "wipes", `Wipe ${n.toLowerCase()}`, `wipe${d}`)),
  ...CORNERS.map(([c, n]) => kind(`wipe_${c}`, "wipes", `Wipe from ${n}`, `wipe${c}`)),
  ...DIRECTIONS.map(([d, n]) =>
    kind(`slide_${d}`, "slides", `Slide ${n.toLowerCase()}`, `slide${d}`),
  ),
  ...DIRECTIONS.map(([d, n]) =>
    kind(`cover_${d}`, "slides", `Cover ${n.toLowerCase()}`, `cover${d}`),
  ),
  ...DIRECTIONS.map(([d, n]) =>
    kind(`reveal_${d}`, "slides", `Reveal ${n.toLowerCase()}`, `reveal${d}`),
  ),
  ...DIRECTIONS.map(([d, n]) =>
    kind(`smooth_${d}`, "smooth", `Smooth ${n.toLowerCase()}`, `smooth${d}`),
  ),
  kind("circle_crop", "shapes", "Circle crop", "circlecrop"),
  kind("rect_crop", "shapes", "Rectangle crop", "rectcrop"),
  kind("circle_open", "shapes", "Circle open", "circleopen"),
  kind("circle_close", "shapes", "Circle close", "circleclose"),
  kind("radial", "shapes", "Radial", "radial"),
  kind("vert_open", "shapes", "Vertical open", "vertopen"),
  kind("vert_close", "shapes", "Vertical close", "vertclose"),
  kind("horz_open", "shapes", "Horizontal open", "horzopen"),
  kind("horz_close", "shapes", "Horizontal close", "horzclose"),
  ...CORNERS.map(([c, n]) => kind(`diag_${c}`, "shapes", `Diagonal from ${n}`, `diag${c}`)),
  kind("slice_left", "slices", "Slice left", "hlslice"),
  kind("slice_right", "slices", "Slice right", "hrslice"),
  kind("slice_up", "slices", "Slice up", "vuslice"),
  kind("slice_down", "slices", "Slice down", "vdslice"),
  kind("wind_left", "slices", "Wind left", "hlwind"),
  kind("wind_right", "slices", "Wind right", "hrwind"),
  kind("wind_up", "slices", "Wind up", "vuwind"),
  kind("wind_down", "slices", "Wind down", "vdwind"),
  kind("pixelize", "effects", "Pixelize", "pixelize"),
  kind("blur", "effects", "Blur", "hblur"),
  kind("squeeze_h", "effects", "Squeeze horizontal", "squeezeh"),
  kind("squeeze_v", "effects", "Squeeze vertical", "squeezev"),
  kind("zoom_in", "effects", "Zoom in", "zoomin"),
]);

const BY_ID = new Map(TRANSITION_KINDS.map((info) => [info.id, info]));

export const TRANSITION_KIND_IDS: readonly string[] = TRANSITION_KINDS.map((info) => info.id);

export function transitionKind(id: string): TransitionKindInfo | undefined {
  return BY_ID.get(id);
}

export function isTransitionKind(id: string): boolean {
  return BY_ID.has(id);
}

/**
 * Catalogue entries whose name matches every word of `query` (case and accents ignored),
 * optionally within one group, in catalogue order.
 */
export function searchTransitions(query: string, group?: TransitionGroup): TransitionKindInfo[] {
  const fold = (text: string) =>
    text
      .normalize("NFD")
      .replace(/\p{Diacritic}/gu, "")
      .toLowerCase();
  const words = fold(query)
    .split(/\s+/)
    .filter((word) => word.length > 0);
  return TRANSITION_KINDS.filter(
    (info) =>
      (group === undefined || info.group === group) &&
      words.every((word) => fold(`${info.name} ${info.id}`).includes(word)),
  );
}

/** Default length of a new Transition. */
export const DEFAULT_TRANSITION_DURATION_US = 500_000;
/** Shortest Transition: one frame at 30 fps, rounded up. */
export const MIN_TRANSITION_DURATION_US = 34_000;
