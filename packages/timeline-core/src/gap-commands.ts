import type { EditCommandV1, TimelineVariantV1 } from "@opencut/contracts";

/*
 * `insert_timeline_gap`: room at a point of the Timeline, for an intro before a lesson or
 * a title card between parts. On every Track, with ripple or not, the Clips from that
 * point on move later, and so do Markers: titles, annotations and the chapters they mark
 * stay with the lesson.
 */

export type GapCommand = Extract<EditCommandV1, { type: "insert_timeline_gap" }>;

export function validateGapCommand(
  variant: TimelineVariantV1,
  command: GapCommand,
  errors: string[],
): void {
  for (const track of variant.tracks) {
    if (!track.rippleEnabled) continue;
    for (const clip of track.clips) {
      if (
        clip.timelineStartUs < command.atUs &&
        clip.timelineStartUs + clip.timelineDurationUs > command.atUs
      ) {
        errors.push(`Clip ${clip.id} runs across the gap; split it there first`);
      }
      if (
        clip.timelineStartUs >= command.atUs &&
        !Number.isSafeInteger(clip.timelineStartUs + clip.timelineDurationUs + command.durationUs)
      ) {
        errors.push(`Clip ${clip.id} would end too late`);
      }
    }
  }
}

export function reduceGapCommand(variant: TimelineVariantV1, command: GapCommand): void {
  for (const track of variant.tracks) {
    for (const clip of track.clips) {
      if (clip.timelineStartUs >= command.atUs) clip.timelineStartUs += command.durationUs;
    }
  }
  if (variant.markers !== undefined) {
    variant.markers = variant.markers.map((marker) =>
      marker.atUs >= command.atUs ? { ...marker, atUs: marker.atUs + command.durationUs } : marker,
    );
  }
}
