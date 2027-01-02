import type {
  CardKind,
  CardSettings,
  ClipV1,
  EditCommandV1,
  ProjectSnapshotV1,
} from "@opencut/contracts";
import { reduceEditCommand } from "@opencut/timeline-core";

import type { ClipRef } from "../store/editor-store.js";
import { activeVariantOf, clipEndUs } from "./timeline-edits.js";
import { orderedTracks } from "./timeline-geometry.js";

/*
 * Putting lesson cards (see contracts/cards.ts) on the Timeline. A card pauses the
 * lesson: everything is cut at the playhead and moved later by the card's length, and the
 * card fills the time made. A lesson template adds learning goals before the lesson and a
 * recap and a quiz after it.
 */

export const CARD_DURATIONS_US: Readonly<Record<CardKind, number>> = {
  pause: 10_000_000,
  quiz: 8_000_000,
  list: 6_000_000,
};

export const CARD_COLORS: Readonly<Record<CardKind, string>> = {
  pause: "#ffc83d",
  quiz: "#43a047",
  list: "#3d5afe",
};

export const NEW_CARDS: Readonly<Record<"pause" | "quiz" | "goals" | "recap", CardSettings>> = {
  pause: {
    kind: "pause",
    title: "Pause and try",
    items: ["Pause the video and try it yourself.", "Then press play to check your answer."],
    answer: null,
  },
  quiz: {
    kind: "quiz",
    title: "Quick check: which is right?",
    items: ["First answer", "Second answer", "Third answer"],
    answer: 0,
  },
  goals: {
    kind: "list",
    title: "In this lesson you will learn",
    items: ["The first idea", "The second idea", "How to use them"],
    answer: null,
  },
  recap: {
    kind: "list",
    title: "What we learned",
    items: ["The first idea", "The second idea", "How to use them"],
    answer: null,
  },
};

function cardClip(id: string, card: CardSettings, atUs: number, durationUs: number): ClipV1 {
  return {
    id,
    assetId: null,
    timelineStartUs: atUs,
    timelineDurationUs: durationUs,
    sourceStartUs: 0,
    sourceDurationUs: durationUs,
    transform: null,
    gain: null,
    generatedContent: {
      type: "annotation",
      shape: "card",
      x1: 0,
      y1: 0,
      x2: 1,
      y2: 1,
      color: CARD_COLORS[card.kind],
      strokeWidthPx: 8,
      label: "",
      card: structuredClone(card),
    },
  };
}

/** A card on a graphics Track free for its time, above the video, or on a new one at the top. */
function addCard(
  snapshot: ProjectSnapshotV1,
  clip: ClipV1,
  newId: () => string,
): { commands: EditCommandV1[]; trackId: string } | null {
  const variant = activeVariantOf(snapshot);
  if (variant === undefined) return null;
  const endUs = clipEndUs(clip);
  const free = orderedTracks(variant).find(
    (track) =>
      track.kind === "graphic" &&
      track.clips.every(
        (other) => other.timelineStartUs >= endUs || clipEndUs(other) <= clip.timelineStartUs,
      ),
  );
  if (free !== undefined) {
    return {
      trackId: free.id,
      commands: [{ type: "add_clip", variantId: variant.id, trackId: free.id, clip }],
    };
  }
  const trackId = newId();
  const order = variant.tracks.reduce((highest, track) => Math.max(highest, track.order), -1) + 1;
  return {
    trackId,
    commands: [
      {
        type: "add_track",
        variantId: variant.id,
        track: { id: trackId, kind: "graphic", order, rippleEnabled: false },
      },
      { type: "add_clip", variantId: variant.id, trackId, clip },
    ],
  };
}

type Built =
  { ok: true; commands: EditCommandV1[]; cards: ClipRef[] } | { ok: false; reason: string };

/** Applies commands to a draft, so each next one is built on the Timeline as it will be. */
function collector(snapshot: ProjectSnapshotV1) {
  let draft = snapshot;
  const commands: EditCommandV1[] = [];
  return {
    get draft() {
      return draft;
    },
    commands,
    push(...next: EditCommandV1[]) {
      for (const command of next) {
        draft = reduceEditCommand(draft, command);
        commands.push(command);
      }
    },
  };
}

/**
 * A card at `atUs` that pauses the lesson: clips running across `atUs` are split there,
 * everything from `atUs` on moves later by the card's length, and the card fills the gap.
 */
export function buildInsertCard(
  snapshot: ProjectSnapshotV1,
  card: CardSettings,
  atUs: number,
  newId: () => string,
  durationUs: number = CARD_DURATIONS_US[card.kind],
): Built {
  const variant = activeVariantOf(snapshot);
  if (variant === undefined) return { ok: false, reason: "The project has no active timeline." };
  const at = Math.max(0, Math.min(Math.round(atUs), variant.durationUs));
  const steps = collector(snapshot);
  try {
    for (const track of variant.tracks) {
      for (const clip of track.clips) {
        if (clip.timelineStartUs < at && clipEndUs(clip) > at) {
          steps.push({
            type: "split_clip",
            variantId: variant.id,
            trackId: track.id,
            clipId: clip.id,
            splitAtUs: at,
            rightClipId: newId(),
          });
        }
      }
    }
    steps.push({ type: "insert_timeline_gap", variantId: variant.id, atUs: at, durationUs });
    const clip = cardClip(newId(), card, at, durationUs);
    const placed = addCard(steps.draft, clip, newId);
    if (placed === null) return { ok: false, reason: "There is no room for the card." };
    steps.push(...placed.commands);
    return {
      ok: true,
      commands: steps.commands,
      cards: [{ trackId: placed.trackId, clipId: clip.id }],
    };
  } catch (error) {
    return {
      ok: false,
      reason:
        error instanceof Error && /Transition/.test(error.message)
          ? "A transition is at the playhead. Move the playhead off it, then add the card."
          : "The card could not be put at the playhead.",
    };
  }
}

/** Learning goals before the lesson, then a recap and a quiz after it. */
export function buildLessonTemplate(snapshot: ProjectSnapshotV1, newId: () => string): Built {
  const goals = buildInsertCard(snapshot, NEW_CARDS.goals, 0, newId);
  if (!goals.ok) return goals;
  const steps = collector(snapshot);
  steps.push(...goals.commands);
  const cards = [...goals.cards];
  for (const card of [NEW_CARDS.recap, NEW_CARDS.quiz]) {
    const end = activeVariantOf(steps.draft)?.durationUs ?? 0;
    const clip = cardClip(newId(), card, end, CARD_DURATIONS_US[card.kind]);
    const placed = addCard(steps.draft, clip, newId);
    if (placed === null) return { ok: false, reason: "There is no room for the cards." };
    steps.push(...placed.commands);
    cards.push({ trackId: placed.trackId, clipId: clip.id });
  }
  return { ok: true, commands: steps.commands, cards };
}
