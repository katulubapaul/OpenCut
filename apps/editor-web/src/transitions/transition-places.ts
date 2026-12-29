import type {
  ProjectSnapshotV1,
  TimelineVariantV1,
  TrackV1,
  TransitionV1,
} from "@opencut/contracts";
import { EASING_NAMES } from "@opencut/motion";
import { transitionWindows } from "@opencut/preview-engine";
import { maxTransitionUs } from "@opencut/timeline-core";
import {
  cutsOf,
  DEFAULT_TRANSITION_DURATION_US,
  fitDuration,
  MIN_TRANSITION_DURATION_US,
  transitionKind,
} from "@opencut/transitions";

/*
 * Where a Transition can go, for the Transitions tab and the Timeline (Requirement 2):
 * at a Cut between two Clips, at the start of a Clip (fading in), or at its end (fading
 * out). Only video and graphic Tracks have Transitions.
 */

/** A place for a Transition: its Track and the Clips on each side (null for a fade). */
export interface TransitionPlaceRef {
  readonly trackId: string;
  readonly fromClipId: string | null;
  readonly toClipId: string | null;
}

export interface TransitionPlace extends TransitionPlaceRef {
  readonly kind: "cut" | "start" | "end";
  readonly label: string;
  /** The Transition there now, if any. */
  readonly existing: TransitionV1 | null;
  /** Longest duration the Clips allow (0 when none fits). */
  readonly maxUs: number;
}

export function placeKey(place: TransitionPlaceRef): string {
  return `${place.trackId}\u0000${place.fromClipId ?? ""}\u0000${place.toClipId ?? ""}`;
}

export function samePlace(a: TransitionPlaceRef | null, b: TransitionPlaceRef | null): boolean {
  return a !== null && b !== null && placeKey(a) === placeKey(b);
}

export function acceptsTransitions(track: Pick<TrackV1, "kind">): boolean {
  return track.kind === "video" || track.kind === "graphic";
}

/** The Transition at a place, if any. */
export function transitionAt(track: TrackV1, place: TransitionPlaceRef): TransitionV1 | null {
  return (
    (track.transitions ?? []).find(
      (transition) =>
        transition.fromClipId === place.fromClipId && transition.toClipId === place.toClipId,
    ) ?? null
  );
}

/**
 * The places around one Clip, in Timeline order: its start (a Cut with the Clip before
 * it, or a fade in), and its end (a Cut with the Clip after it, or a fade out).
 */
export function placesAroundClip(
  snapshot: ProjectSnapshotV1,
  variant: TimelineVariantV1,
  trackId: string,
  clipId: string,
  name: (clipId: string) => string,
): TransitionPlace[] {
  const track = variant.tracks.find((candidate) => candidate.id === trackId);
  if (track === undefined || !acceptsTransitions(track)) return [];
  if (!track.clips.some((clip) => clip.id === clipId)) return [];
  const cuts = cutsOf(track);
  const before = cuts.find((cut) => cut.toClipId === clipId);
  const after = cuts.find((cut) => cut.fromClipId === clipId);
  const refs: { ref: TransitionPlaceRef; kind: TransitionPlace["kind"]; label: string }[] = [
    before === undefined
      ? {
          ref: { trackId, fromClipId: null, toClipId: clipId },
          kind: "start",
          label: "Fade in at the start",
        }
      : {
          ref: { trackId, fromClipId: before.fromClipId, toClipId: clipId },
          kind: "cut",
          label: `Cut from ${name(before.fromClipId)}`,
        },
    after === undefined
      ? {
          ref: { trackId, fromClipId: clipId, toClipId: null },
          kind: "end",
          label: "Fade out at the end",
        }
      : {
          ref: { trackId, fromClipId: clipId, toClipId: after.toClipId },
          kind: "cut",
          label: `Cut to ${name(after.toClipId)}`,
        },
  ];
  return refs.map(({ ref, kind, label }) => ({
    ...ref,
    kind,
    label,
    existing: transitionAt(track, ref),
    maxUs: maxTransitionUs(track, ref, snapshot.assets) ?? 0,
  }));
}

/** The place described by `ref`, if it is still a place on the Timeline. */
export function placeFor(
  snapshot: ProjectSnapshotV1,
  variant: TimelineVariantV1,
  ref: TransitionPlaceRef,
  name: (clipId: string) => string,
): TransitionPlace | null {
  const clipId = ref.toClipId ?? ref.fromClipId;
  if (clipId === null) return null;
  return (
    placesAroundClip(snapshot, variant, ref.trackId, clipId, name).find((place) =>
      samePlace(place, ref),
    ) ?? null
  );
}

/** The Cut nearest Timeline time `timeUs` on a Track, within `thresholdUs`. */
export function cutNear(
  track: TrackV1,
  timeUs: number,
  thresholdUs: number,
): TransitionPlaceRef | null {
  if (!acceptsTransitions(track)) return null;
  let best: { ref: TransitionPlaceRef; distance: number } | null = null;
  for (const cut of cutsOf(track)) {
    const distance = Math.abs(cut.atUs - timeUs);
    if (distance <= thresholdUs && (best === null || distance < best.distance)) {
      best = {
        ref: { trackId: track.id, fromClipId: cut.fromClipId, toClipId: cut.toClipId },
        distance,
      };
    }
  }
  return best?.ref ?? null;
}

/** A Transition of `kind` for a place, keeping the settings of the one there. */
export function transitionFor(
  place: TransitionPlace,
  kind: string,
  createId: () => string,
): TransitionV1 {
  const existing = place.existing;
  return {
    id: existing?.id ?? createId(),
    kind,
    fromClipId: place.fromClipId,
    toClipId: place.toClipId,
    durationUs: fitDuration(existing?.durationUs ?? DEFAULT_TRANSITION_DURATION_US, place.maxUs)
      .durationUs,
    easing: existing?.easing ?? "ease_in_out",
    audioCrossfade: existing?.audioCrossfade ?? true,
  };
}

/** The duration a drag of a Transition marker's edge to `timeUs` asks for. */
export function durationFromEdge(
  track: TrackV1,
  transition: TransitionV1,
  edge: "start" | "end",
  timeUs: number,
): number {
  const window = transitionWindows(track).find((item) => item.transition.id === transition.id);
  if (window === undefined) return transition.durationUs;
  const requested =
    transition.fromClipId !== null && transition.toClipId !== null
      ? // Centred on the Cut: both edges move together.
        2 * Math.abs(timeUs - (window.startUs + window.endUs) / 2)
      : edge === "start"
        ? window.endUs - timeUs
        : timeUs - window.startUs;
  return Math.max(MIN_TRANSITION_DURATION_US, Math.round(requested));
}

/** Seconds for durations: "0.5 seconds", "1.25 seconds". */
export function secondsText(us: number): string {
  const seconds = Math.round(us / 10_000) / 100;
  return `${String(seconds)} second${seconds === 1 ? "" : "s"}`;
}

/** A Transition for assistive technology (Requirement 10.2). */
export function describeTransition(
  transition: TransitionV1,
  name: (clipId: string) => string,
): string {
  const kind = transitionKind(transition.kind)?.name ?? transition.kind;
  const where =
    transition.fromClipId !== null && transition.toClipId !== null
      ? `between ${name(transition.fromClipId)} and ${name(transition.toClipId)}`
      : transition.toClipId !== null
        ? `fading in ${name(transition.toClipId)}`
        : `fading out ${name(transition.fromClipId ?? "")}`;
  return `${kind} transition, ${secondsText(transition.durationUs)}, ${EASING_NAMES[transition.easing].toLowerCase()}, ${where}${transition.audioCrossfade ? "" : ", sound not blended"}`;
}

/** Recently used Transition Kinds, newest first, kept in local storage. */
const RECENT_KEY = "opencut.recentTransitions";
const RECENT_LIMIT = 6;

export function recentKinds(storage: Pick<Storage, "getItem"> | null): string[] {
  try {
    const parsed = JSON.parse(storage?.getItem(RECENT_KEY) ?? "[]") as unknown;
    return Array.isArray(parsed)
      ? parsed
          .filter((id): id is string => typeof id === "string" && transitionKind(id) !== undefined)
          .slice(0, RECENT_LIMIT)
      : [];
  } catch {
    return [];
  }
}

export function rememberKind(
  storage: Pick<Storage, "getItem" | "setItem"> | null,
  kind: string,
): string[] {
  const next = [kind, ...recentKinds(storage).filter((id) => id !== kind)].slice(0, RECENT_LIMIT);
  try {
    storage?.setItem(RECENT_KEY, JSON.stringify(next));
  } catch {
    // Storage may be full or turned off; the list then lasts for this session only.
  }
  return next;
}

/** Drag data type for dragging a Transition Kind from the picker onto the Timeline. */
export const TRANSITION_DRAG_TYPE = "application/x-opencut-transition";
