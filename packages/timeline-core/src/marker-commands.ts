import type { EditCommandV1, MarkerV1, TimelineVariantV1 } from "@opencut/contracts";

/*
 * Timeline Markers (`set_marker`, `remove_marker`). A Marker belongs to one version of the
 * Timeline and stays at its time when Clips move or ripple, like a sequence marker.
 */

export type MarkerCommand = Extract<EditCommandV1, { type: "set_marker" | "remove_marker" }>;

/** Most Markers a version can have. */
export const MAX_MARKERS = 1_000;

/** The version's Markers in time order (then by id, so the order is stable). */
export function markersOf(variant: Pick<TimelineVariantV1, "markers">): MarkerV1[] {
  return [...(variant.markers ?? [])].sort(
    (left, right) => left.atUs - right.atUs || left.id.localeCompare(right.id),
  );
}

export function validateMarkerCommand(
  variant: TimelineVariantV1,
  command: MarkerCommand,
  errors: string[],
): void {
  const markers = variant.markers ?? [];
  if (command.type === "remove_marker") {
    if (!markers.some((marker) => marker.id === command.markerId)) {
      errors.push(`Unknown marker ${command.markerId}`);
    }
    return;
  }
  const { marker: value } = command;
  if (!Number.isSafeInteger(value.atUs) || value.atUs < 0) {
    errors.push("A marker's time must be zero or later");
  }
  if (value.label.length > 200) errors.push("A marker's name can be at most 200 characters");
  const exists = markers.some((marker) => marker.id === value.id);
  if (!exists && markers.length >= MAX_MARKERS) {
    errors.push(`A version can have at most ${String(MAX_MARKERS)} markers`);
  }
}

export function reduceMarkerCommand(variant: TimelineVariantV1, command: MarkerCommand): void {
  const others = (variant.markers ?? []).filter(
    (marker) =>
      marker.id !== (command.type === "remove_marker" ? command.markerId : command.marker.id),
  );
  const next =
    command.type === "set_marker" ? [...others, structuredClone(command.marker)] : others;
  if (next.length === 0) delete variant.markers;
  else variant.markers = markersOf({ markers: next });
}
