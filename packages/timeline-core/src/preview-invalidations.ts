import type { ClipV1, EditCommandV1, ProjectSnapshotV1, TrackV1 } from "@opencut/contracts";

type TrackKind = TrackV1["kind"];

export type PreviewInvalidationTarget = "audio" | "captions" | "composition" | "layout";

export interface PreviewInvalidation {
  variantId: string;
  startUs: number;
  endUs: number;
  targets: PreviewInvalidationTarget[];
  reason: EditCommandV1["type"];
}

const TARGET_ORDER: readonly PreviewInvalidationTarget[] = [
  "composition",
  "audio",
  "captions",
  "layout",
];

export function createPreviewInvalidations(
  snapshot: ProjectSnapshotV1,
  command: EditCommandV1,
): PreviewInvalidation[] {
  if (command.type === "create_variant") {
    const source = snapshot.variants[command.sourceVariantId];
    return [
      invalidation(
        command.variantId,
        0,
        source?.durationUs ?? 0,
        ["composition", "audio", "captions", "layout"],
        command.type,
      ),
    ];
  }

  const variant = snapshot.variants[command.variantId];
  const fullEndUs = variant?.durationUs ?? 0;

  switch (command.type) {
    case "add_clip": {
      const track = findTrack(snapshot, command.variantId, command.trackId);
      return [fromClip(command.variantId, command.clip, targetsForTrack(track), command.type)];
    }
    case "trim_clip": {
      const track = findTrack(snapshot, command.variantId, command.trackId);
      const existing = findClip(track, command.clipId);
      const startUs = Math.min(
        existing?.timelineStartUs ?? command.timelineStartUs,
        command.timelineStartUs,
      );
      const endUs = Math.max(
        clipEnd(existing),
        command.timelineStartUs + command.timelineDurationUs,
      );
      return [
        invalidation(command.variantId, startUs, endUs, targetsForTrack(track), command.type),
      ];
    }
    case "split_clip": {
      const track = findTrack(snapshot, command.variantId, command.trackId);
      const clip = findClip(track, command.clipId);
      return [
        clip === undefined
          ? fullInvalidation(command.variantId, fullEndUs, targetsForTrack(track), command.type)
          : fromClip(command.variantId, clip, targetsForTrack(track), command.type),
      ];
    }
    case "move_clip": {
      const sourceTrack = findTrack(snapshot, command.variantId, command.sourceTrackId);
      const targetTrack = findTrack(snapshot, command.variantId, command.targetTrackId);
      const clip = findClip(sourceTrack, command.clipId);
      const startUs = Math.min(
        clip?.timelineStartUs ?? command.timelineStartUs,
        command.timelineStartUs,
      );
      const endUs = Math.max(
        clipEnd(clip),
        command.timelineStartUs + (clip?.timelineDurationUs ?? 0),
      );
      return [
        invalidation(
          command.variantId,
          startUs,
          endUs,
          mergeTargets(targetsForTrack(sourceTrack), targetsForTrack(targetTrack)),
          command.type,
        ),
      ];
    }
    case "duplicate_clip": {
      const sourceTrack = findTrack(snapshot, command.variantId, command.sourceTrackId);
      const targetTrack = findTrack(snapshot, command.variantId, command.targetTrackId);
      const clip = findClip(sourceTrack, command.clipId);
      return [
        invalidation(
          command.variantId,
          command.timelineStartUs,
          command.timelineStartUs + (clip?.timelineDurationUs ?? 0),
          targetsForTrack(targetTrack),
          command.type,
        ),
      ];
    }
    case "delete_clip": {
      const track = findTrack(snapshot, command.variantId, command.trackId);
      const clip = findClip(track, command.clipId);
      return [
        clip === undefined
          ? fullInvalidation(command.variantId, fullEndUs, targetsForTrack(track), command.type)
          : fromClip(command.variantId, clip, targetsForTrack(track), command.type),
      ];
    }
    case "insert_timeline_gap": {
      const targets = mergeTargets(
        ...(variant?.tracks.map((track) => targetsForTrack(track)) ?? [["composition"]]),
      );
      return [
        invalidation(
          command.variantId,
          command.atUs,
          fullEndUs + command.durationUs,
          targets,
          command.type,
        ),
      ];
    }
    case "speed_up_timeline_ranges": {
      const targets = mergeTargets(
        ...(variant?.tracks.map((track) => targetsForTrack(track)) ?? [["composition"]]),
      );
      return [
        invalidation(
          command.variantId,
          command.ranges[0]?.startUs ?? 0,
          fullEndUs,
          targets,
          command.type,
        ),
      ];
    }
    case "remove_timeline_range": {
      const targets = mergeTargets(
        ...(variant?.tracks.map((track) => targetsForTrack(track)) ?? [["composition"]]),
      );
      return [
        invalidation(
          command.variantId,
          command.range.startUs,
          Math.max(command.range.endUs, fullEndUs),
          targets,
          command.type,
        ),
      ];
    }
    case "update_caption": {
      const track = findTrack(snapshot, command.variantId, command.trackId);
      const clip = findClip(track, command.clipId);
      return [
        invalidation(
          command.variantId,
          Math.min(clip?.timelineStartUs ?? command.range.startUs, command.range.startUs),
          Math.max(clipEnd(clip), command.range.endUs),
          ["captions"],
          command.type,
        ),
      ];
    }
    case "set_caption_clips": {
      const track = findTrack(snapshot, command.variantId, command.trackId);
      const ends = [...(track?.clips ?? []), ...command.clips].map((clip) => clipEnd(clip));
      return [
        fullInvalidation(command.variantId, Math.max(0, ...ends), ["captions"], command.type),
      ];
    }
    case "add_track":
      // An empty Track changes nothing that Preview shows.
      return [];
    case "set_aspect_ratio":
      return [
        fullInvalidation(
          command.variantId,
          fullEndUs,
          ["composition", "captions", "layout"],
          command.type,
        ),
      ];
    case "set_reframe":
      return [
        fullInvalidation(command.variantId, fullEndUs, ["composition", "layout"], command.type),
      ];
    case "select_variant":
      return [
        fullInvalidation(
          command.variantId,
          fullEndUs,
          ["composition", "audio", "captions", "layout"],
          command.type,
        ),
      ];
    case "apply_layout_template":
      return [
        fullInvalidation(
          command.variantId,
          fullEndUs,
          ["composition", "captions", "layout"],
          command.type,
        ),
      ];
    case "set_transition":
    case "remove_transition":
    case "apply_transition_to_track":
      // A Transition changes picture and sound around its Cut; the Cut moves nothing, so
      // the whole Track's span is redrawn to keep this simple and correct.
      return [
        fullInvalidation(command.variantId, fullEndUs, ["composition", "audio"], command.type),
      ];
    case "style_text_overlays":
      return command.targets.flatMap((target) => {
        const clip = findClip(
          findTrack(snapshot, command.variantId, target.trackId),
          target.clipId,
        );
        return clip === undefined
          ? []
          : [fromClip(command.variantId, clip, ["composition"], command.type)];
      });
    case "set_ducking":
      return [fullInvalidation(command.variantId, fullEndUs, ["audio"], command.type)];
    case "replace_clip_asset":
      return [
        fullInvalidation(command.variantId, fullEndUs, ["composition", "audio"], command.type),
      ];
    case "set_marker":
    case "remove_marker":
      // Markers are not drawn in the Preview or exported.
      return [];
    case "insert_freeze_frame":
    case "set_clip_speed":
      // The Clip's length changes, and with ripple everything after it moves.
      return [
        fullInvalidation(
          command.variantId,
          fullEndUs,
          ["composition", "audio", "captions"],
          command.type,
        ),
      ];
    case "set_clip_audio": {
      // Only the sound changes; the picture is redrawn as before.
      const clip = findClip(
        findTrack(snapshot, command.variantId, command.trackId),
        command.clipId,
      );
      return clip === undefined ? [] : [fromClip(command.variantId, clip, ["audio"], command.type)];
    }
    case "set_clip_color":
    case "set_clip_chroma_key":
    case "set_clip_equation":
    case "update_blur":
    case "update_zoom":
    case "update_annotation":
    case "set_clip_transform":
    case "update_text":
    case "set_clip_animation":
    case "apply_title_preset": {
      const track = findTrack(snapshot, command.variantId, command.trackId);
      const clip = findClip(track, command.clipId);
      return clip === undefined
        ? []
        : [fromClip(command.variantId, clip, ["composition"], command.type)];
    }
  }
}

function findTrack(
  snapshot: ProjectSnapshotV1,
  variantId: string,
  trackId: string,
): TrackV1 | undefined {
  return snapshot.variants[variantId]?.tracks.find((track) => track.id === trackId);
}

function findClip(track: TrackV1 | undefined, clipId: string): ClipV1 | undefined {
  return track?.clips.find((clip) => clip.id === clipId);
}

function clipEnd(clip: ClipV1 | undefined): number {
  return clip === undefined ? 0 : clip.timelineStartUs + clip.timelineDurationUs;
}

function targetsForTrack(track: TrackV1 | undefined): PreviewInvalidationTarget[] {
  return [targetForKind(track?.kind ?? "video")];
}

function targetForKind(kind: TrackKind): PreviewInvalidationTarget {
  if (kind === "audio") return "audio";
  if (kind === "caption") return "captions";
  return "composition";
}

function mergeTargets(
  ...groups: readonly PreviewInvalidationTarget[][]
): PreviewInvalidationTarget[] {
  const targets = new Set(groups.flat());
  return TARGET_ORDER.filter((target) => targets.has(target));
}

function fromClip(
  variantId: string,
  clip: ClipV1,
  targets: PreviewInvalidationTarget[],
  reason: EditCommandV1["type"],
): PreviewInvalidation {
  return invalidation(
    variantId,
    clip.timelineStartUs,
    clip.timelineStartUs + clip.timelineDurationUs,
    targets,
    reason,
  );
}

function fullInvalidation(
  variantId: string,
  endUs: number,
  targets: PreviewInvalidationTarget[],
  reason: EditCommandV1["type"],
): PreviewInvalidation {
  return invalidation(variantId, 0, endUs, targets, reason);
}

function invalidation(
  variantId: string,
  startUs: number,
  endUs: number,
  targets: PreviewInvalidationTarget[],
  reason: EditCommandV1["type"],
): PreviewInvalidation {
  return {
    variantId,
    startUs,
    endUs: Math.max(startUs, endUs),
    targets: mergeTargets(targets),
    reason,
  };
}
