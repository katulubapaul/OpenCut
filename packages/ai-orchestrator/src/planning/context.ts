import type { ProjectSnapshotV1, TimeRange } from "@opencut/contracts";
import { transcriptWordsOnTimeline } from "@opencut/timeline-core";

/*
 * The minimum context an AI provider receives for one plan (Requirements 10.1, 10.2).
 *
 * Included: the active Timeline's duration, aspect ratio, and Tracks with Clip timing and
 * kind; Caption text; and Transcript words placed on the Timeline, limited to the
 * selected ranges. Media is referred to by aliases ("media-1"), Tracks and Clips by
 * aliases too.
 *
 * Never included: the Project name or ID, file names, paths or URIs, fingerprints, probe
 * details, asset IDs, edit history, other variants, or anything outside the selection.
 *
 * Aliases map back to real IDs only inside OpenCut, when the answer is compiled.
 */

export interface PlanningContextClip {
  readonly clip: string;
  readonly kind: "media" | "caption" | "text" | "chapter_marker" | "emphasis" | "blur" | "zoom";
  /** Media alias for media Clips. */
  readonly media: string | null;
  readonly startUs: number;
  readonly endUs: number;
  /** Text of Captions and title cards. */
  readonly text: string | null;
}

export interface PlanningContext {
  readonly timeline: {
    readonly durationUs: number;
    readonly aspectRatio: "16:9" | "9:16" | "1:1" | "4:5";
    readonly tracks: readonly {
      readonly track: string;
      readonly kind: "video" | "audio" | "caption" | "graphic";
      readonly clips: readonly PlanningContextClip[];
    }[];
  };
  /** Words in Timeline time, in order: [startUs, endUs, text]. */
  readonly transcript: readonly (readonly [number, number, string])[];
  /** Selected Timeline ranges, or the whole Timeline. */
  readonly selection: readonly TimeRange[];
}

export interface ContextAliases {
  readonly tracks: ReadonlyMap<string, string>;
  readonly clips: ReadonlyMap<string, string>;
  readonly media: ReadonlyMap<string, string>;
}

export interface BuiltContext {
  readonly context: PlanningContext;
  readonly aliases: ContextAliases;
  /** Exactly the JSON sent to the provider. */
  readonly serialized: string;
}

function overlapsAny(startUs: number, endUs: number, ranges: readonly TimeRange[]): boolean {
  return ranges.some((range) => startUs < range.endUs && range.startUs < endUs);
}

export function buildPlanningContext(
  snapshot: ProjectSnapshotV1,
  selectedRanges: readonly TimeRange[],
): BuiltContext {
  const variant = snapshot.variants[snapshot.activeVariantId];
  if (variant === undefined) throw new RangeError("The Project has no active variant.");
  const selection =
    selectedRanges.length === 0
      ? [{ startUs: 0, endUs: Math.max(1, variant.durationUs) }]
      : [...selectedRanges];
  const trackAliases = new Map<string, string>();
  const clipAliases = new Map<string, string>();
  const mediaAliases = new Map<string, string>();
  const mediaAlias = (assetId: string) => {
    let alias = [...mediaAliases.entries()].find(([, real]) => real === assetId)?.[0];
    if (alias === undefined) {
      alias = `media-${String(mediaAliases.size + 1)}`;
      mediaAliases.set(alias, assetId);
    }
    return alias;
  };

  const tracks = [...variant.tracks]
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
    .map((track, trackIndex) => {
      const trackAlias = `track-${String(trackIndex + 1)}`;
      trackAliases.set(trackAlias, track.id);
      const clips = [...track.clips]
        .sort((a, b) => a.timelineStartUs - b.timelineStartUs || a.id.localeCompare(b.id))
        .filter((clip) =>
          overlapsAny(
            clip.timelineStartUs,
            clip.timelineStartUs + clip.timelineDurationUs,
            selection,
          ),
        )
        .map((clip, clipIndex): PlanningContextClip => {
          const clipAlias = `${trackAlias}-clip-${String(clipIndex + 1)}`;
          clipAliases.set(clipAlias, clip.id);
          const content = clip.generatedContent;
          return {
            clip: clipAlias,
            kind: content === null ? "media" : content.type,
            media: clip.assetId === null ? null : mediaAlias(clip.assetId),
            startUs: clip.timelineStartUs,
            endUs: clip.timelineStartUs + clip.timelineDurationUs,
            text:
              content?.type === "caption" || content?.type === "text"
                ? content.text
                : content?.type === "chapter_marker"
                  ? content.title
                  : content?.type === "emphasis"
                    ? content.label
                    : null,
          };
        });
      return { track: trackAlias, kind: track.kind, clips };
    });

  const words = Object.values(snapshot.transcripts)
    .flatMap((transcript) => transcriptWordsOnTimeline(snapshot, transcript))
    .filter((word) => overlapsAny(word.startUs, word.endUs, selection))
    .sort((a, b) => a.startUs - b.startUs || a.endUs - b.endUs);
  const transcript = words.map((word) => [word.startUs, word.endUs, word.text] as const);

  const context: PlanningContext = {
    timeline: { durationUs: variant.durationUs, aspectRatio: variant.aspectRatio, tracks },
    transcript,
    selection,
  };
  return {
    context,
    aliases: { tracks: trackAliases, clips: clipAliases, media: mediaAliases },
    serialized: JSON.stringify(context),
  };
}
