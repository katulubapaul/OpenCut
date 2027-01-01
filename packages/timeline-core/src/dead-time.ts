import {
  isClipAudible,
  isClipSpeedAllowed,
  MAX_CLIP_SPEED,
  MAX_SPEED_UP_RANGES,
  type ClipV1,
  type EditCommandV1,
  type ProjectSnapshotV1,
  type TimeRange,
  type TimelineVariantV1,
  type TrackV1,
} from "@opencut/contracts";

/*
 * Speeding up dead time: the pauses in a lesson where nobody speaks (typing, waiting for
 * a program, thinking) play faster instead of being cut, so the viewer still sees what
 * happens.
 *
 * `speed_up_timeline_ranges` plays each range `speed` times faster on every ripple Track,
 * as `remove_timeline_range` removes a range from them: a video or sound Clip is split at
 * the range's edges and the piece inside plays faster (its pitch is kept); text,
 * pictures and graphics inside the range get shorter; everything after moves earlier.
 * Tracks without ripple, and Markers, stay where they are, as for a removal.
 *
 * `findDeadTime` finds the pauses from the Transcripts: time where a transcribed Clip
 * plays and no word is spoken, with a short natural pause kept next to each word. Time
 * where another sound plays (music, an untranscribed voice-over), a Transition runs, or a
 * Clip is already too fast to speed up further is left alone.
 */

export type SpeedUpCommand = Extract<EditCommandV1, { type: "speed_up_timeline_ranges" }>;

const endOf = (clip: Pick<ClipV1, "timelineStartUs" | "timelineDurationUs">) =>
  clip.timelineStartUs + clip.timelineDurationUs;

/** The Timeline time `t` moves to once the ranges play faster. */
export function speedUpMapping(
  ranges: readonly TimeRange[],
  speed: number,
): (timeUs: number) => number {
  const compressed = ranges.map((range) => ({
    ...range,
    lengthUs: Math.ceil((range.endUs - range.startUs) / speed),
  }));
  return (timeUs) => {
    let savedUs = 0;
    for (const range of compressed) {
      if (timeUs <= range.startUs) break;
      if (timeUs < range.endUs) {
        return range.startUs - savedUs + Math.ceil((timeUs - range.startUs) / speed);
      }
      savedUs += range.endUs - range.startUs - range.lengthUs;
    }
    return timeUs - savedUs;
  };
}

/** How much shorter the Timeline gets. */
export function speedUpSavingUs(ranges: readonly TimeRange[], speed: number): number {
  return ranges.reduce(
    (sum, range) =>
      sum + range.endUs - range.startUs - Math.ceil((range.endUs - range.startUs) / speed),
    0,
  );
}

/** Source offset of Timeline offset `offsetUs` in a Clip, as split_clip uses. */
function sourceOffsetAt(clip: ClipV1, offsetUs: number): number {
  if (offsetUs <= 0) return 0;
  if (offsetUs >= clip.timelineDurationUs) return clip.sourceDurationUs;
  return Math.floor((clip.sourceDurationUs * offsetUs) / clip.timelineDurationUs);
}

function pieceId(clip: ClipV1, atUs: number): string {
  const suffix = `~fast-${String(atUs)}`;
  return `${clip.id.slice(0, Math.max(0, 256 - suffix.length))}${suffix}`;
}

/** Whether a Clip has a speed (video and sound), so it is split rather than shortened. */
function hasSpeed(snapshot: ProjectSnapshotV1, clip: ClipV1): boolean {
  const asset = clip.assetId === null ? undefined : snapshot.assets[clip.assetId];
  return asset?.kind === "video" || asset?.kind === "audio";
}

/**
 * A Clip once the ranges play faster: pieces for video and sound, or the Clip itself
 * shortened and moved. Errors name what cannot be done.
 */
function speedUpClip(
  snapshot: ProjectSnapshotV1,
  clip: ClipV1,
  ranges: readonly TimeRange[],
  speed: number,
  map: (timeUs: number) => number,
  errors: string[],
): ClipV1[] {
  const startUs = clip.timelineStartUs;
  const endUs = endOf(clip);
  if (!hasSpeed(snapshot, clip)) {
    const from = map(startUs);
    const to = Math.max(from + 1, map(endUs));
    const next: ClipV1 = { ...clip, timelineStartUs: from, timelineDurationUs: to - from };
    // Text and pictures show the same at every moment: their source is as long as they are.
    if (clip.sourceDurationUs === clip.timelineDurationUs) next.sourceDurationUs = to - from;
    return [next];
  }
  const cuts = [
    startUs,
    ...ranges
      .flatMap((range) => [range.startUs, range.endUs])
      .filter((atUs) => atUs > startUs && atUs < endUs),
    endUs,
  ];
  const pieces: ClipV1[] = [];
  for (let index = 0; index + 1 < cuts.length; index += 1) {
    const a = cuts[index]!;
    const b = cuts[index + 1]!;
    const sourceA = sourceOffsetAt(clip, a - startUs);
    const sourceB = sourceOffsetAt(clip, b - startUs);
    const from = map(a);
    const to = map(b);
    const piece: ClipV1 = {
      ...clip,
      id: index === 0 ? clip.id : pieceId(clip, a),
      timelineStartUs: from,
      timelineDurationUs: to - from,
      sourceStartUs: clip.sourceStartUs + sourceA,
      sourceDurationUs: sourceB - sourceA,
    };
    if (index > 0) delete piece.fadeInUs;
    if (index + 2 < cuts.length) delete piece.fadeOutUs;
    if (piece.timelineDurationUs < 1 || piece.sourceDurationUs < 1) {
      errors.push(`Clip ${clip.id} would have a piece too short to play at ${String(a)} µs`);
    } else if (!isClipSpeedAllowed(piece.sourceDurationUs, piece.timelineDurationUs)) {
      errors.push(
        `Clip ${clip.id} already plays too fast to be sped up ${String(speed)} times: it would go over ${String(MAX_CLIP_SPEED * 100)}%`,
      );
    }
    pieces.push(piece);
  }
  return pieces;
}

function rangesError(variant: TimelineVariantV1, command: SpeedUpCommand): string | null {
  let previousEndUs = 0;
  for (const range of command.ranges) {
    if (range.startUs < previousEndUs) return "The ranges must be in order, without overlaps";
    previousEndUs = range.endUs;
  }
  if (previousEndUs > variant.durationUs) return `A range ends after variant ${variant.id}`;
  return null;
}

/** Each Transition's time on the Timeline, widened by its length on each side. */
function transitionSpans(track: TrackV1): TimeRange[] {
  return (track.transitions ?? []).flatMap((transition) => {
    const clip =
      track.clips.find((item) => item.id === transition.fromClipId) ??
      track.clips.find((item) => item.id === transition.toClipId);
    if (clip === undefined) return [];
    const atUs = clip.id === transition.fromClipId ? endOf(clip) : clip.timelineStartUs;
    return [
      {
        startUs: Math.max(0, atUs - transition.durationUs),
        endUs: atUs + transition.durationUs,
      },
    ];
  });
}

const overlaps = (a: TimeRange, b: TimeRange) => a.startUs < b.endUs && b.startUs < a.endUs;

export function validateSpeedUpCommand(
  snapshot: ProjectSnapshotV1,
  variant: TimelineVariantV1,
  command: SpeedUpCommand,
  errors: string[],
): void {
  const problem = rangesError(variant, command);
  if (problem !== null) {
    errors.push(problem);
    return;
  }
  const map = speedUpMapping(command.ranges, command.speed);
  const ids = new Set(variant.tracks.flatMap((track) => track.clips.map((clip) => clip.id)));
  for (const track of variant.tracks) {
    if (!track.rippleEnabled) continue;
    for (const span of transitionSpans(track)) {
      if (command.ranges.some((range) => overlaps(range, span))) {
        errors.push(`A range overlaps a Transition on track ${track.id}`);
        return;
      }
    }
    for (const clip of track.clips) {
      for (const piece of speedUpClip(snapshot, clip, command.ranges, command.speed, map, errors)) {
        if (piece.id === clip.id) continue;
        if (ids.has(piece.id)) errors.push(`Speeding up would repeat clip id ${piece.id}`);
        ids.add(piece.id);
      }
    }
  }
}

export function reduceSpeedUpCommand(
  snapshot: ProjectSnapshotV1,
  variant: TimelineVariantV1,
  command: SpeedUpCommand,
): void {
  const map = speedUpMapping(command.ranges, command.speed);
  const errors: string[] = [];
  for (const track of variant.tracks) {
    if (!track.rippleEnabled) continue;
    const lastPiece = new Map<string, string>();
    track.clips = track.clips.flatMap((clip) => {
      const pieces = speedUpClip(snapshot, clip, command.ranges, command.speed, map, errors);
      lastPiece.set(clip.id, pieces.at(-1)?.id ?? clip.id);
      return pieces;
    });
    // A Clip's end is now its last piece's end, so its outgoing Transition moves there.
    if (track.transitions !== undefined) {
      track.transitions = track.transitions.map((transition) =>
        transition.fromClipId === null || !lastPiece.has(transition.fromClipId)
          ? transition
          : { ...transition, fromClipId: lastPiece.get(transition.fromClipId) ?? null },
      );
    }
  }
  if (errors.length > 0) throw new Error(`Validated speed-up failed: ${errors.join("; ")}`);
}

export interface DeadTimeOptions {
  /** Pauses at least this long are sped up. */
  readonly minPauseUs: number;
  /** Time kept at normal speed next to each word, on each side. */
  readonly keepUs: number;
  readonly speed: number;
}

export const DEFAULT_DEAD_TIME_OPTIONS: DeadTimeOptions = {
  minPauseUs: 1_500_000,
  keepUs: 300_000,
  speed: 4,
};

/** Why a pause was left at normal speed. */
export type DeadTimeSkip = "other_sound" | "transition" | "too_fast";

export interface DeadTimePlan {
  /** The ranges to speed up, in today's Timeline time. */
  readonly ranges: TimeRange[];
  readonly savedUs: number;
  /** Pauses (or parts of them) left alone, with the reason. */
  readonly skipped: { readonly range: TimeRange; readonly reason: DeadTimeSkip }[];
  /** Clips with sound that have no Transcript, so their pauses cannot be found. */
  readonly untranscribedClips: number;
}

/** Sorted, merged ranges. */
function merge(ranges: readonly TimeRange[]): TimeRange[] {
  const sorted = [...ranges].sort((a, b) => a.startUs - b.startUs);
  const merged: TimeRange[] = [];
  for (const range of sorted) {
    const last = merged.at(-1);
    if (last !== undefined && range.startUs <= last.endUs) {
      merged[merged.length - 1] = {
        startUs: last.startUs,
        endUs: Math.max(last.endUs, range.endUs),
      };
    } else merged.push({ ...range });
  }
  return merged;
}

/** `ranges` without any time in `minus`. */
function subtract(ranges: readonly TimeRange[], minus: readonly TimeRange[]): TimeRange[] {
  const holes = merge(minus);
  const result: TimeRange[] = [];
  for (const range of ranges) {
    let startUs = range.startUs;
    for (const hole of holes) {
      if (hole.endUs <= startUs || hole.startUs >= range.endUs) continue;
      if (hole.startUs > startUs) result.push({ startUs, endUs: hole.startUs });
      startUs = Math.max(startUs, hole.endUs);
    }
    if (startUs < range.endUs) result.push({ startUs, endUs: range.endUs });
  }
  return result;
}

/** Where a source range of a Clip shows on the Timeline, or null when it does not. */
function onTimeline(clip: ClipV1, source: TimeRange): TimeRange | null {
  const from = Math.max(source.startUs, clip.sourceStartUs);
  const to = Math.min(source.endUs, clip.sourceStartUs + clip.sourceDurationUs);
  if (to <= from) return null;
  const at = (sourceUs: number) =>
    clip.timelineStartUs +
    Math.round(((sourceUs - clip.sourceStartUs) * clip.timelineDurationUs) / clip.sourceDurationUs);
  return { startUs: at(from), endUs: Math.max(at(from) + 1, at(to)) };
}

/** The pauses of the active version (or `variantId`) that can play faster. */
export function findDeadTime(
  snapshot: ProjectSnapshotV1,
  options: DeadTimeOptions = DEFAULT_DEAD_TIME_OPTIONS,
  variantId: string = snapshot.activeVariantId,
): DeadTimePlan {
  const variant = snapshot.variants[variantId];
  const empty = { ranges: [], savedUs: 0, skipped: [], untranscribedClips: 0 };
  if (variant === undefined) return empty;
  const transcripts = Object.values(snapshot.transcripts).filter(
    (transcript) => transcript.status === "completed" || transcript.status === "partial",
  );
  const transcribed = new Set(transcripts.map((transcript) => transcript.assetId));
  const covered: TimeRange[] = [];
  const speech: TimeRange[] = [];
  const otherSound: TimeRange[] = [];
  const tooFast: TimeRange[] = [];
  const untranscribed = new Set<string>();
  for (const track of variant.tracks) {
    for (const clip of track.clips) {
      const span = { startUs: clip.timelineStartUs, endUs: endOf(clip) };
      if (
        track.rippleEnabled &&
        hasSpeed(snapshot, clip) &&
        !isClipSpeedAllowed(clip.sourceDurationUs * options.speed, clip.timelineDurationUs)
      ) {
        tooFast.push(span);
      }
      const asset = clip.assetId === null ? undefined : snapshot.assets[clip.assetId];
      const sound =
        asset !== undefined &&
        track.kind !== "graphic" &&
        isClipAudible(clip) &&
        asset.probe.streams.some((stream) => stream.kind === "audio");
      if (!sound) continue;
      if (!transcribed.has(asset.id)) {
        otherSound.push(span);
        untranscribed.add(clip.id);
        continue;
      }
      covered.push(span);
      for (const transcript of transcripts) {
        if (transcript.assetId !== asset.id) continue;
        const heard = [
          ...transcript.segments.flatMap((segment) => segment.words),
          ...transcript.failedRanges,
        ];
        for (const word of heard) {
          const range = onTimeline(clip, word);
          if (range !== null) speech.push(range);
        }
      }
    }
  }
  const keep = options.keepUs;
  const pauses = subtract(merge(covered), speech)
    .filter((pause) => pause.endUs - pause.startUs >= options.minPauseUs)
    .map((pause) => ({
      startUs: pause.startUs + (pause.startUs === 0 ? 0 : keep),
      endUs: Math.min(variant.durationUs, pause.endUs - keep),
    }))
    .filter((pause) => pause.endUs > pause.startUs);
  const transitions = variant.tracks
    .filter((track) => track.rippleEnabled)
    .flatMap(transitionSpans);
  const skipped: DeadTimePlan["skipped"] = [];
  const blockers: [DeadTimeSkip, TimeRange[]][] = [
    ["other_sound", otherSound],
    ["transition", transitions],
    ["too_fast", tooFast],
  ];
  let ranges = pauses;
  for (const [reason, blocked] of blockers) {
    const left = subtract(ranges, blocked);
    for (const range of subtract(ranges, left)) skipped.push({ range, reason });
    ranges = left;
  }
  // Very short pieces save almost nothing and would only add cuts.
  ranges = ranges
    .filter((range) => range.endUs - range.startUs >= 400_000)
    .slice(0, MAX_SPEED_UP_RANGES);
  return {
    ranges,
    savedUs: speedUpSavingUs(ranges, options.speed),
    skipped: skipped.sort((a, b) => a.range.startUs - b.range.startUs),
    untranscribedClips: untranscribed.size,
  };
}
