import {
  CANVAS_SIZES,
  MAX_KEYS_LABEL,
  type AnnotationShape,
  type ClipV1,
  type EditCommandV1,
  type ProjectSnapshotV1,
  type SourceAssetV1,
  type TimelineVariantV1,
  type TrackV1,
} from "@opencut/contracts";
import { BASE_TEXT_STYLE, validateEditCommand } from "@opencut/timeline-core";

import type { ClipRef } from "../store/editor-store.js";
import { orderedTracks } from "./timeline-geometry.js";

/*
 * Builders that turn Timeline gestures into EditCommands for the active variant. Each
 * builder checks its command with the same validator the local service uses, so the UI
 * can disable an action before sending a command the service would reject.
 */

/** Shortest Clip a trim may leave: one frame at 30 fps. */
export const MIN_CLIP_DURATION_US = 33_333;

export type EditBuildResult =
  | { readonly ok: true; readonly command: EditCommandV1 }
  | { readonly ok: false; readonly reason: string };

export interface LocatedClip {
  readonly track: TrackV1;
  readonly clip: ClipV1;
}

export function activeVariantOf(snapshot: ProjectSnapshotV1): TimelineVariantV1 | undefined {
  return snapshot.variants[snapshot.activeVariantId];
}

export function locateClip(
  variant: TimelineVariantV1 | undefined,
  ref: ClipRef,
): LocatedClip | undefined {
  const track = variant?.tracks.find((candidate) => candidate.id === ref.trackId);
  const clip = track?.clips.find((candidate) => candidate.id === ref.clipId);
  return track === undefined || clip === undefined ? undefined : { track, clip };
}

export function clipEndUs(clip: ClipV1): number {
  return clip.timelineStartUs + clip.timelineDurationUs;
}

function failure(reason: string): EditBuildResult {
  return { ok: false, reason };
}

function checked(snapshot: ProjectSnapshotV1, command: EditCommandV1): EditBuildResult {
  const result = validateEditCommand(snapshot, command);
  return result.valid ? { ok: true, command } : failure(result.errors[0] ?? "Invalid edit.");
}

/** Source time per Timeline time for a Clip. Asset Clips without speed changes use 1. */
function sourceRate(clip: ClipV1): number {
  return clip.sourceDurationUs / clip.timelineDurationUs;
}

/** The length of an asset as a Clip, or null when it cannot be placed on a Timeline. */
export function assetClipDurationUs(asset: SourceAssetV1): number | null {
  if (asset.kind === "document") return null;
  return asset.probe.durationUs > 0 ? asset.probe.durationUs : null;
}

/**
 * Adds a Source Asset at `atUs` on the first compatible Track, in Track order. Video
 * assets go to video Tracks and audio assets to audio Tracks before anything else.
 */
export function buildAddAsset(
  snapshot: ProjectSnapshotV1,
  assetId: string,
  atUs: number,
  clipId: string,
): EditBuildResult {
  const variant = activeVariantOf(snapshot);
  const asset = snapshot.assets[assetId];
  if (variant === undefined) return failure("The project has no active timeline.");
  if (asset === undefined) return failure("The source asset no longer exists.");
  if (asset.availability !== "available") {
    return failure("The source file is missing or unsupported, so it cannot be added.");
  }
  const durationUs = assetClipDurationUs(asset);
  if (durationUs === null) {
    return failure(`A ${asset.kind} without a duration cannot be added to the timeline.`);
  }
  const preferredKind = asset.kind === "audio" ? "audio" : "video";
  const tracks = orderedTracks(variant);
  const candidates = [
    ...tracks.filter((track) => track.kind === preferredKind),
    ...tracks.filter((track) => track.kind !== preferredKind),
  ];
  const clip: ClipV1 = {
    id: clipId,
    assetId,
    timelineStartUs: Math.max(0, Math.round(atUs)),
    timelineDurationUs: durationUs,
    sourceStartUs: 0,
    sourceDurationUs: durationUs,
    transform: null,
    gain: asset.kind === "image" ? null : 1,
    generatedContent: null,
  };
  for (const track of candidates) {
    const result = checked(snapshot, {
      type: "add_clip",
      variantId: variant.id,
      trackId: track.id,
      clip,
    });
    if (result.ok) return result;
  }
  return failure(`The timeline has no track that accepts a ${asset.kind} clip.`);
}

/**
 * Adds a Source Asset at `atUs` like `buildAddAsset`, except that an audio file goes on
 * the first audio Track that is free for its whole length, or on a new audio Track when
 * none is, so it plays over the video and the other sound (music under a lesson, a
 * voice-over) without covering another Clip. A video or picture likewise goes on the
 * first video Track free for its whole length, or on a new video Track above. Returns the commands in order (a new
 * Track first, when one is needed).
 */
export function buildAddAssetCommands(
  snapshot: ProjectSnapshotV1,
  assetId: string,
  atUs: number,
  ids: { readonly clipId: string; readonly trackId: string },
): { ok: true; commands: EditCommandV1[]; trackId: string } | { ok: false; reason: string } {
  const placed = buildAddAsset(snapshot, assetId, atUs, ids.clipId);
  const variant = activeVariantOf(snapshot);
  const asset = snapshot.assets[assetId];
  const durationUs = asset === undefined ? null : assetClipDurationUs(asset);
  // A video or picture goes on the first video Track free for its whole length, or on a
  // new video Track above the others (a green screen presenter over a slide, picture in
  // picture), so it never covers or hides under another Clip.
  if (
    placed.ok &&
    placed.command.type === "add_clip" &&
    variant !== undefined &&
    (asset?.kind === "video" || asset?.kind === "image") &&
    durationUs !== null
  ) {
    const clip = placed.command.clip;
    const endUs = clip.timelineStartUs + clip.timelineDurationUs;
    const free = orderedTracks(variant).find(
      (track) =>
        track.kind === "video" &&
        track.clips.every(
          (other) => other.timelineStartUs >= endUs || clipEndUs(other) <= clip.timelineStartUs,
        ),
    );
    if (free !== undefined) {
      return { ok: true, trackId: free.id, commands: [{ ...placed.command, trackId: free.id }] };
    }
    const order = variant.tracks.reduce((highest, track) => Math.max(highest, track.order), -1) + 1;
    return {
      ok: true,
      trackId: ids.trackId,
      commands: [
        {
          type: "add_track",
          variantId: variant.id,
          track: { id: ids.trackId, kind: "video", order, rippleEnabled: false },
        },
        { ...placed.command, trackId: ids.trackId },
      ],
    };
  }
  if (!placed.ok) return placed;
  const command = placed.command;
  if (variant === undefined || asset?.kind !== "audio" || command.type !== "add_clip") {
    return {
      ok: true,
      commands: [command],
      trackId: command.type === "add_clip" ? command.trackId : "",
    };
  }
  const clip = command.clip;
  const endUs = clip.timelineStartUs + clip.timelineDurationUs;
  const free = orderedTracks(variant).find(
    (track) =>
      track.kind === "audio" &&
      track.clips.every(
        (other) =>
          other.timelineStartUs >= endUs ||
          other.timelineStartUs + other.timelineDurationUs <= clip.timelineStartUs,
      ),
  );
  if (free !== undefined) {
    return { ok: true, commands: [{ ...command, trackId: free.id }], trackId: free.id };
  }
  const order = variant.tracks.reduce((highest, track) => Math.max(highest, track.order), -1) + 1;
  return {
    ok: true,
    trackId: ids.trackId,
    commands: [
      {
        type: "add_track",
        variantId: variant.id,
        track: { id: ids.trackId, kind: "audio", order, rippleEnabled: false },
      },
      { ...command, trackId: ids.trackId },
    ],
  };
}

/** Slides last 5 s each unless the user picks another length. */
export const DEFAULT_SLIDE_DURATION_US = 5_000_000;

/**
 * Places pictures (slides from a PDF) one after another from `atUs`, each for
 * `durationUs`, on the first video Track that is free for all of them, or on a new video
 * Track above the others when none is. Returns the commands in order (a new Track first,
 * when one is needed) and the Clip IDs in slide order.
 */
export function buildAddSlidesCommands(
  snapshot: ProjectSnapshotV1,
  assetIds: readonly string[],
  atUs: number,
  durationUs: number,
  ids: { readonly clipIds: readonly string[]; readonly trackId: string },
):
  | { ok: true; commands: EditCommandV1[]; trackId: string; endUs: number }
  | { ok: false; reason: string } {
  const refuse = (reason: string) => ({ ok: false as const, reason });
  const variant = activeVariantOf(snapshot);
  if (variant === undefined) return refuse("The project has no active timeline.");
  if (assetIds.length === 0) return refuse("There are no slides to add.");
  if (ids.clipIds.length < assetIds.length) return refuse("Not enough clip IDs.");
  const length = Math.max(MIN_CLIP_DURATION_US, Math.round(durationUs));
  const startUs = Math.max(0, Math.round(atUs));
  const endUs = startUs + length * assetIds.length;
  const clips: ClipV1[] = [];
  for (const [index, assetId] of assetIds.entries()) {
    const asset = snapshot.assets[assetId];
    if (asset === undefined) return refuse("A slide is no longer in the project.");
    if (asset.kind !== "image" || asset.availability !== "available") {
      return refuse("Only pictures can be placed as slides.");
    }
    clips.push({
      id: ids.clipIds[index]!,
      assetId,
      timelineStartUs: startUs + index * length,
      timelineDurationUs: length,
      sourceStartUs: 0,
      sourceDurationUs: length,
      transform: null,
      gain: null,
      generatedContent: null,
    });
  }
  const free = orderedTracks(variant).find(
    (track) =>
      track.kind === "video" &&
      track.clips.every((other) => other.timelineStartUs >= endUs || clipEndUs(other) <= startUs),
  );
  const trackId = free?.id ?? ids.trackId;
  const commands: EditCommandV1[] = [];
  if (free === undefined) {
    const order = variant.tracks.reduce((highest, track) => Math.max(highest, track.order), -1) + 1;
    commands.push({
      type: "add_track",
      variantId: variant.id,
      track: { id: trackId, kind: "video", order, rippleEnabled: false },
    });
  } else {
    // Checked against the snapshot; a new Track is empty, so its Clips cannot collide.
    for (const clip of clips) {
      const result = checked(snapshot, {
        type: "add_clip",
        variantId: variant.id,
        trackId,
        clip,
      });
      if (!result.ok) return refuse(result.reason);
    }
  }
  for (const clip of clips) {
    commands.push({ type: "add_clip", variantId: variant.id, trackId, clip });
  }
  return { ok: true, commands, trackId, endUs };
}

/** The latest a Clip's end can extend to without running past its Source Asset. */
function maxEndUs(snapshot: ProjectSnapshotV1, clip: ClipV1): number {
  if (clip.assetId === null) return Number.MAX_SAFE_INTEGER;
  const asset = snapshot.assets[clip.assetId];
  if (asset === undefined) return clipEndUs(clip);
  // A still picture can be held for any length.
  if (asset.kind === "image") return Number.MAX_SAFE_INTEGER;
  const remainingSourceUs = asset.probe.durationUs - clip.sourceStartUs;
  return clip.timelineStartUs + Math.floor(remainingSourceUs / sourceRate(clip));
}

/** The earliest a Clip's start can move to without reading before its source start. */
function minStartUs(clip: ClipV1): number {
  if (clip.assetId === null) return 0;
  return Math.max(0, clip.timelineStartUs - Math.floor(clip.sourceStartUs / sourceRate(clip)));
}

/**
 * Moves one edge of a Clip to `targetUs`, clamped so the Clip keeps at least
 * MIN_CLIP_DURATION_US and stays inside its Source Asset (a still picture can be held for
 * any length). The opposite edge stays put.
 */
export function buildTrim(
  snapshot: ProjectSnapshotV1,
  ref: ClipRef,
  edge: "start" | "end",
  targetUs: number,
): EditBuildResult {
  const variant = activeVariantOf(snapshot);
  const located = locateClip(variant, ref);
  if (variant === undefined || located === undefined) return failure("The clip no longer exists.");
  const { clip } = located;
  const still = clip.assetId !== null && snapshot.assets[clip.assetId]?.kind === "image";
  const rate = sourceRate(clip);
  const endUs = clipEndUs(clip);
  const target = Math.round(targetUs);

  let timelineStartUs = clip.timelineStartUs;
  let timelineDurationUs = clip.timelineDurationUs;
  let sourceStartUs = clip.sourceStartUs;
  let sourceDurationUs = clip.sourceDurationUs;

  if (edge === "start") {
    const latest = endUs - MIN_CLIP_DURATION_US;
    const start = Math.min(Math.max(target, still ? 0 : minStartUs(clip)), latest);
    if (start === clip.timelineStartUs) return failure("The clip start is already there.");
    const sourceEndUs = clip.sourceStartUs + clip.sourceDurationUs;
    timelineStartUs = start;
    timelineDurationUs = endUs - start;
    if (still) {
      // A picture shows the same at every moment: its source is as long as the Clip.
      sourceStartUs = 0;
      sourceDurationUs = timelineDurationUs;
    } else {
      sourceStartUs = Math.max(
        0,
        Math.round(clip.sourceStartUs + (start - clip.timelineStartUs) * rate),
      );
      sourceDurationUs = sourceEndUs - sourceStartUs;
    }
  } else {
    const earliest = clip.timelineStartUs + MIN_CLIP_DURATION_US;
    const end = Math.max(Math.min(target, maxEndUs(snapshot, clip)), earliest);
    if (end === endUs) return failure("The clip end is already there.");
    timelineDurationUs = end - clip.timelineStartUs;
    sourceDurationUs = Math.max(1, Math.round(timelineDurationUs * rate));
  }
  if (timelineDurationUs < MIN_CLIP_DURATION_US || sourceDurationUs <= 0) {
    return failure("The clip is too short to trim further.");
  }
  return checked(snapshot, {
    type: "trim_clip",
    variantId: variant.id,
    trackId: ref.trackId,
    clipId: ref.clipId,
    timelineStartUs,
    timelineDurationUs,
    sourceStartUs,
    sourceDurationUs,
  });
}

export function buildSplit(
  snapshot: ProjectSnapshotV1,
  ref: ClipRef,
  atUs: number,
  rightClipId: string,
): EditBuildResult {
  const variant = activeVariantOf(snapshot);
  const located = locateClip(variant, ref);
  if (variant === undefined || located === undefined) return failure("The clip no longer exists.");
  const { clip } = located;
  if (atUs <= clip.timelineStartUs || atUs >= clipEndUs(clip)) {
    return failure("The playhead is not inside the clip.");
  }
  return checked(snapshot, {
    type: "split_clip",
    variantId: variant.id,
    trackId: ref.trackId,
    clipId: ref.clipId,
    splitAtUs: Math.round(atUs),
    rightClipId,
  });
}

export function buildMove(
  snapshot: ProjectSnapshotV1,
  ref: ClipRef,
  targetTrackId: string,
  startUs: number,
): EditBuildResult {
  const variant = activeVariantOf(snapshot);
  const located = locateClip(variant, ref);
  if (variant === undefined || located === undefined) return failure("The clip no longer exists.");
  const timelineStartUs = Math.max(0, Math.round(startUs));
  if (timelineStartUs === located.clip.timelineStartUs && targetTrackId === ref.trackId) {
    return failure("The clip is already there.");
  }
  return checked(snapshot, {
    type: "move_clip",
    variantId: variant.id,
    sourceTrackId: ref.trackId,
    targetTrackId,
    clipId: ref.clipId,
    timelineStartUs,
  });
}

/** Duplicates a Clip onto the same Track, directly after the original. */
export function buildDuplicate(
  snapshot: ProjectSnapshotV1,
  ref: ClipRef,
  duplicateClipId: string,
): EditBuildResult {
  const variant = activeVariantOf(snapshot);
  const located = locateClip(variant, ref);
  if (variant === undefined || located === undefined) return failure("The clip no longer exists.");
  return checked(snapshot, {
    type: "duplicate_clip",
    variantId: variant.id,
    sourceTrackId: ref.trackId,
    targetTrackId: ref.trackId,
    clipId: ref.clipId,
    duplicateClipId,
    timelineStartUs: clipEndUs(located.clip),
  });
}

export function buildDelete(snapshot: ProjectSnapshotV1, ref: ClipRef): EditBuildResult {
  const variant = activeVariantOf(snapshot);
  if (variant === undefined || locateClip(variant, ref) === undefined) {
    return failure("The clip no longer exists.");
  }
  return checked(snapshot, {
    type: "delete_clip",
    variantId: variant.id,
    trackId: ref.trackId,
    clipId: ref.clipId,
  });
}

/**
 * Clips a split at the playhead applies to: the selected Clips under the playhead, or
 * every Clip under the playhead when no selected Clip is under it.
 */
export function splitTargets(
  snapshot: ProjectSnapshotV1,
  selection: readonly ClipRef[],
  playheadUs: number,
): ClipRef[] {
  const variant = activeVariantOf(snapshot);
  if (variant === undefined) return [];
  const under = (clip: ClipV1) => playheadUs > clip.timelineStartUs && playheadUs < clipEndUs(clip);
  const selectedUnder = selection.filter((ref) => {
    const located = locateClip(variant, ref);
    return located !== undefined && under(located.clip);
  });
  if (selectedUnder.length > 0) return selectedUnder;
  return orderedTracks(variant).flatMap((track) =>
    track.clips.filter(under).map((clip) => ({ trackId: track.id, clipId: clip.id })),
  );
}

/** Length of a new Text Overlay (Requirement 5.1). */
export const NEW_TEXT_DURATION_US = 3_000_000;

/**
 * Adds a Text Overlay at `atUs` for 3 seconds, on the lowest graphics Track above the
 * video that has room, or on a new graphics Track at the top. Returns the commands in
 * order (a new Track first, when one is needed).
 */
export function buildAddText(
  snapshot: ProjectSnapshotV1,
  atUs: number,
  ids: { readonly clipId: string; readonly trackId: string },
): { ok: true; commands: EditCommandV1[]; trackId: string } | { ok: false; reason: string } {
  const clip: ClipV1 = {
    id: ids.clipId,
    assetId: null,
    timelineStartUs: Math.max(0, Math.round(atUs)),
    timelineDurationUs: NEW_TEXT_DURATION_US,
    sourceStartUs: 0,
    sourceDurationUs: NEW_TEXT_DURATION_US,
    transform: null,
    gain: null,
    generatedContent: {
      type: "text",
      text: "Your text",
      style: {
        fontFamily: "sans-serif",
        fontSizePx: 48,
        color: "#ffffff",
        backgroundColor: null,
        align: "center",
      },
      textStyle: BASE_TEXT_STYLE,
    },
  };
  return placeOverlay(snapshot, clip, ids.trackId);
}

/** Puts an overlay Clip on the lowest graphics Track above the video that has room, or on a new one at the top. */
function placeOverlay(
  snapshot: ProjectSnapshotV1,
  clip: ClipV1,
  newTrackId: string,
): { ok: true; commands: EditCommandV1[]; trackId: string } | { ok: false; reason: string } {
  const variant = activeVariantOf(snapshot);
  if (variant === undefined) return { ok: false, reason: "The project has no active timeline." };
  const tracks = orderedTracks(variant);
  const lastVideo = tracks.reduce(
    (found, track, index) => (track.kind === "video" ? index : found),
    -1,
  );
  for (const track of tracks.slice(lastVideo + 1)) {
    if (track.kind !== "graphic") continue;
    const command: EditCommandV1 = {
      type: "add_clip",
      variantId: variant.id,
      trackId: track.id,
      clip,
    };
    if (validateEditCommand(snapshot, command).valid) {
      return { ok: true, commands: [command], trackId: track.id };
    }
  }
  const order = tracks.reduce((highest, track) => Math.max(highest, track.order), -1) + 1;
  return {
    ok: true,
    trackId: newTrackId,
    commands: [
      {
        type: "add_track",
        variantId: variant.id,
        track: { id: newTrackId, kind: "graphic", order, rippleEnabled: false },
      },
      { type: "add_clip", variantId: variant.id, trackId: newTrackId, clip },
    ],
  };
}

/** Length of a new blur. */
export const NEW_BLUR_DURATION_US = 3_000_000;

/**
 * Adds a blur at `atUs` for 3 seconds over the middle of the picture, on the lowest
 * graphics Track above the video that has room (as text is placed).
 */
/** How long a new annotation lasts. */
export const NEW_ANNOTATION_DURATION_US = 3_000_000;

/** Where a new annotation of each shape goes, as fractions of the picture. */
const NEW_ANNOTATION_POINTS: Readonly<
  Record<AnnotationShape, readonly [number, number, number, number]>
> = {
  arrow: [0.3, 0.7, 0.48, 0.52],
  box: [0.35, 0.35, 0.65, 0.65],
  circle: [0.4, 0.35, 0.6, 0.65],
  highlight: [0.3, 0.46, 0.7, 0.54],
  spotlight: [0.35, 0.3, 0.65, 0.7],
  // A circle: 6% of the width is 10.7% of the height in 16:9.
  step: [0.1, 0.1, 0.16, 0.2066],
  // A bar near the bottom, above where captions go; its height sets the size of the keys.
  keys: [0.25, 0.72, 0.75, 0.8],
  // A circle 8% of the width across.
  click: [0.46, 0.4289, 0.54, 0.5711],
  // A panel over most of the picture, leaving room for a title above and captions below.
  code: [0.1, 0.2, 0.9, 0.78],
  // Cards fill the picture (see lesson-cards.ts).
  card: [0, 0, 1, 1],
};

/** How long each new annotation lasts: a click is brief, a shortcut long enough to read. */
const NEW_ANNOTATION_DURATIONS_US: Readonly<Partial<Record<AnnotationShape, number>>> = {
  keys: 2_000_000,
  click: 1_000_000,
  code: 6_000_000,
};

/** The code a new code callout shows, to be replaced with the lesson's own. */
export const NEW_CODE_SAMPLE = [
  "def average(numbers):",
  '    """The mean of a list of numbers."""',
  "    total = sum(numbers)",
  "    return total / len(numbers)",
  "",
  "print(average([4, 8, 15, 16]))  # 10.75",
].join("\n");

const NEW_ANNOTATION_COLORS: Readonly<Record<AnnotationShape, string>> = {
  arrow: "#ff5722",
  box: "#ff5722",
  circle: "#ff5722",
  highlight: "#ffeb3b",
  spotlight: "#000000",
  step: "#3d5afe",
  keys: "#f5f5f5",
  click: "#ffeb3b",
  code: "#ffd54f",
  card: "#ffc83d",
};

/**
 * An annotation at `atUs` on a free graphics Track above the video, for 3 seconds (a
 * shortcut 2 s, a click 1 s, code 6 s). A step badge gets the next number: one more than the steps
 * already in the version. A shortcut shows `keys` (Ctrl + C when not given).
 */
export function buildAddAnnotation(
  snapshot: ProjectSnapshotV1,
  shape: AnnotationShape,
  atUs: number,
  ids: { readonly clipId: string; readonly trackId: string },
  keys = "Ctrl + C",
): { ok: true; commands: EditCommandV1[]; trackId: string } | { ok: false; reason: string } {
  const durationUs = NEW_ANNOTATION_DURATIONS_US[shape] ?? NEW_ANNOTATION_DURATION_US;
  const variant = activeVariantOf(snapshot);
  const steps =
    variant?.tracks
      .flatMap((track) => track.clips)
      .filter(
        (clip) =>
          clip.generatedContent?.type === "annotation" && clip.generatedContent.shape === "step",
      ).length ?? 0;
  const [x1, y1, x2, y2] = NEW_ANNOTATION_POINTS[shape];
  return placeOverlay(
    snapshot,
    {
      id: ids.clipId,
      assetId: null,
      timelineStartUs: Math.max(0, Math.round(atUs)),
      timelineDurationUs: durationUs,
      sourceStartUs: 0,
      sourceDurationUs: durationUs,
      transform: null,
      gain: null,
      generatedContent: {
        type: "annotation",
        shape,
        x1,
        y1,
        x2,
        y2,
        color: NEW_ANNOTATION_COLORS[shape],
        strokeWidthPx: shape === "highlight" ? 4 : shape === "click" ? 6 : 8,
        label:
          shape === "step"
            ? String(Math.min(999, steps + 1))
            : shape === "keys"
              ? keys.trim().slice(0, MAX_KEYS_LABEL)
              : "",
        ...(shape === "code"
          ? {
              code: {
                text: NEW_CODE_SAMPLE,
                language: "python" as const,
                highlightLines: [3, 4],
                theme: "dark" as const,
                lineNumbers: true,
              },
            }
          : {}),
      },
    },
    ids.trackId,
  );
}

/** How long a new Zoom clip lasts, and how fast it eases in and out. */
export const NEW_ZOOM_DURATION_US = 4_000_000;
export const NEW_ZOOM_RAMP_US = 500_000;

/**
 * A Zoom clip at `atUs`: 2x towards the centre of the picture. It goes on a graphics
 * Track just above the bottom video Track, so it enlarges the main video (a screen
 * recording) but not what is drawn above it: captions, titles, and a webcam in a corner.
 * A graphics Track there that holds only zooms is reused when the clip fits.
 */
export function buildAddZoom(
  snapshot: ProjectSnapshotV1,
  atUs: number,
  ids: { readonly clipId: string; readonly trackId: string },
): { ok: true; commands: EditCommandV1[]; trackId: string } | { ok: false; reason: string } {
  const variant = activeVariantOf(snapshot);
  if (variant === undefined) return { ok: false, reason: "The project has no active timeline." };
  const clip: ClipV1 = {
    id: ids.clipId,
    assetId: null,
    timelineStartUs: Math.max(0, Math.round(atUs)),
    timelineDurationUs: NEW_ZOOM_DURATION_US,
    sourceStartUs: 0,
    sourceDurationUs: NEW_ZOOM_DURATION_US,
    transform: null,
    gain: null,
    generatedContent: {
      type: "zoom",
      center: { x: 0.5, y: 0.5 },
      scale: 2,
      rampUs: NEW_ZOOM_RAMP_US,
    },
  };
  const tracks = orderedTracks(variant);
  const bottom = tracks.find((track) => track.kind === "video");
  const order = (bottom?.order ?? -1) + 1;
  for (const track of tracks) {
    const zoomsOnly = track.clips.every((item) => item.generatedContent?.type === "zoom");
    if (track.kind !== "graphic" || track.order !== order || !zoomsOnly) continue;
    const command: EditCommandV1 = {
      type: "add_clip",
      variantId: variant.id,
      trackId: track.id,
      clip,
    };
    if (validateEditCommand(snapshot, command).valid) {
      return { ok: true, commands: [command], trackId: track.id };
    }
  }
  return {
    ok: true,
    trackId: ids.trackId,
    commands: [
      {
        type: "add_track",
        variantId: variant.id,
        track: { id: ids.trackId, kind: "graphic", order, rippleEnabled: false },
      },
      { type: "add_clip", variantId: variant.id, trackId: ids.trackId, clip },
    ],
  };
}

export function buildAddBlur(
  snapshot: ProjectSnapshotV1,
  atUs: number,
  ids: { readonly clipId: string; readonly trackId: string },
): { ok: true; commands: EditCommandV1[]; trackId: string } | { ok: false; reason: string } {
  return placeOverlay(
    snapshot,
    {
      id: ids.clipId,
      assetId: null,
      timelineStartUs: Math.max(0, Math.round(atUs)),
      timelineDurationUs: NEW_BLUR_DURATION_US,
      sourceStartUs: 0,
      sourceDurationUs: NEW_BLUR_DURATION_US,
      transform: null,
      gain: null,
      generatedContent: {
        type: "blur",
        shape: "rectangle",
        region: { x: 0.35, y: 0.35, width: 0.3, height: 0.3 },
        strengthPx: 24,
      },
    },
    ids.trackId,
  );
}

/** How long a new equation shows. */
export const NEW_EQUATION_DURATION_US = 5_000_000;

/**
 * A picture of an equation (made at 192 px per em) at `atUs` for 5 s, centred on a free
 * graphics Track above the video, at 96 px per em of the canvas (the size of a heading),
 * smaller when it would not fit. It keeps its LaTeX, so it can be edited.
 */
export function buildAddEquation(
  snapshot: ProjectSnapshotV1,
  assetId: string,
  equation: NonNullable<ClipV1["equation"]>,
  atUs: number,
  ids: { readonly clipId: string; readonly trackId: string },
): { ok: true; commands: EditCommandV1[]; trackId: string } | { ok: false; reason: string } {
  const variant = activeVariantOf(snapshot);
  const asset = snapshot.assets[assetId];
  const stream = asset?.probe.streams.find((item) => item.kind === "video" && item.width !== null);
  if (variant === undefined || stream?.width == null || stream.height == null) {
    return { ok: false, reason: "The equation picture is not in the project." };
  }
  const canvas = CANVAS_SIZES[variant.aspectRatio];
  const fit = Math.min(canvas.width / stream.width, canvas.height / stream.height);
  const shown = Math.min(
    stream.width / 2,
    canvas.width * 0.9,
    (canvas.height * 0.8 * stream.width) / stream.height,
  );
  return placeOverlay(
    snapshot,
    {
      id: ids.clipId,
      assetId,
      timelineStartUs: Math.max(0, Math.round(atUs)),
      timelineDurationUs: NEW_EQUATION_DURATION_US,
      sourceStartUs: 0,
      sourceDurationUs: NEW_EQUATION_DURATION_US,
      transform: {
        x: 0,
        y: 0,
        scale: Math.round((shown / (stream.width * fit)) * 10_000) / 10_000,
        rotationDeg: 0,
        cropTop: 0,
        cropRight: 0,
        cropBottom: 0,
        cropLeft: 0,
      },
      gain: null,
      generatedContent: null,
      equation: { ...equation },
    },
    ids.trackId,
  );
}
