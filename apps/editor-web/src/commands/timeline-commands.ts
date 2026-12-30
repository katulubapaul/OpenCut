import type { ProjectSnapshotV1 } from "@opencut/contracts";
import { markersOf } from "@opencut/timeline-core";

import type { ClipRef, EditorStore } from "../store/editor-store.js";
import {
  buildAddText,
  buildDuplicate,
  buildMove,
  buildSplit,
  buildTrim,
  locateClip,
  activeVariantOf,
  splitTargets,
  type EditBuildResult,
} from "../timeline/timeline-edits.js";
import {
  LARGE_NUDGE_US,
  NUDGE_US,
  orderedTracks,
  ZOOM_LEVELS_PX_PER_SECOND,
} from "../timeline/timeline-geometry.js";
import type { CommandDefinition } from "./command-registry.js";

export interface TimelineCommandContext {
  store: EditorStore;
}

export const TIMELINE_COMMAND_IDS = {
  addText: "timeline.addText",
  split: "timeline.splitAtPlayhead",
  duplicate: "timeline.duplicateSelection",
  trimStart: "timeline.trimStartToPlayhead",
  trimEnd: "timeline.trimEndToPlayhead",
  nudgeLeft: "timeline.nudgeLeft",
  nudgeRight: "timeline.nudgeRight",
  nudgeLeftLarge: "timeline.nudgeLeftLarge",
  nudgeRightLarge: "timeline.nudgeRightLarge",
  moveTrackUp: "timeline.moveToTrackAbove",
  moveTrackDown: "timeline.moveToTrackBelow",
  togglePlay: "playback.togglePlay",
  stepBack: "playback.stepBack",
  stepForward: "playback.stepForward",
  stepBackLarge: "playback.stepBackLarge",
  stepForwardLarge: "playback.stepForwardLarge",
  zoomIn: "view.zoomIn",
  zoomOut: "view.zoomOut",
  toggleSnapping: "view.toggleSnapping",
  addMarker: "markers.add",
  nextMarker: "markers.next",
  previousMarker: "markers.previous",
} as const;

function openSnapshot(store: EditorStore): ProjectSnapshotV1 | null {
  const { project } = store.getState();
  return project.status === "ready" ? project.snapshot : null;
}

/** The one selected Clip, when exactly one is selected. */
function singleSelection(store: EditorStore): ClipRef | null {
  const clips = store.getState().selection.clips;
  return clips.length === 1 ? (clips[0] ?? null) : null;
}

/** Builds a command for each selected Clip; enabled when at least one is valid. */
function forEachSelected(
  store: EditorStore,
  build: (snapshot: ProjectSnapshotV1, ref: ClipRef) => EditBuildResult,
): EditBuildResult[] {
  const snapshot = openSnapshot(store);
  if (snapshot === null) return [];
  return store.getState().selection.clips.map((ref) => build(snapshot, ref));
}

async function dispatchAll(store: EditorStore, results: readonly EditBuildResult[]) {
  for (const result of results) {
    if (result.ok) await store.dispatchCommand(result.command);
  }
}

function nudge(store: EditorStore, deltaUs: number): EditBuildResult[] {
  return forEachSelected(store, (snapshot, ref) => {
    const located = locateClip(activeVariantOf(snapshot), ref);
    if (located === undefined) return { ok: false, reason: "The clip no longer exists." };
    return buildMove(snapshot, ref, ref.trackId, located.clip.timelineStartUs + deltaUs);
  });
}

/** Moves the selected Clip to the nearest Track above or below that accepts it. */
function moveToAdjacentTrack(store: EditorStore, direction: -1 | 1): EditBuildResult | null {
  const snapshot = openSnapshot(store);
  const ref = singleSelection(store);
  const variant = snapshot === null ? undefined : activeVariantOf(snapshot);
  if (snapshot === null || ref === null || variant === undefined) return null;
  const located = locateClip(variant, ref);
  if (located === undefined) return null;
  const tracks = orderedTracks(variant);
  const index = tracks.findIndex((track) => track.id === ref.trackId);
  for (let next = index + direction; next >= 0 && next < tracks.length; next += direction) {
    const target = tracks[next];
    if (target === undefined) break;
    const result = buildMove(snapshot, ref, target.id, located.clip.timelineStartUs);
    if (result.ok) return result;
  }
  return null;
}

function stepPlayhead(store: EditorStore, deltaUs: number): void {
  store.setPlayhead(store.getState().playheadUs + deltaUs);
}

const anyOk = (results: readonly EditBuildResult[]) => results.some((result) => result.ok);

export const TIMELINE_COMMANDS: readonly CommandDefinition<TimelineCommandContext>[] = [
  {
    id: TIMELINE_COMMAND_IDS.addText,
    label: "Add text at playhead",
    group: "timeline",
    shortcuts: ["T"],
    isEnabled: ({ store }) => openSnapshot(store) !== null,
    run: async ({ store }) => {
      const snapshot = openSnapshot(store);
      if (snapshot === null) return;
      const result = buildAddText(snapshot, store.getState().playheadUs, {
        clipId: store.newId(),
        trackId: store.newId(),
      });
      if (!result.ok) return;
      for (const command of result.commands) {
        if (!(await store.dispatchCommand(command))) return;
      }
      const added = result.commands.at(-1);
      if (added?.type === "add_clip") {
        // Select it, so the Text tab edits it straight away.
        store.setSelection([{ trackId: result.trackId, clipId: added.clip.id }]);
      }
    },
  },
  {
    id: TIMELINE_COMMAND_IDS.split,
    label: "Split at playhead",
    group: "timeline",
    shortcuts: ["S"],
    isEnabled: ({ store }) => {
      const snapshot = openSnapshot(store);
      const state = store.getState();
      return (
        snapshot !== null &&
        splitTargets(snapshot, state.selection.clips, state.playheadUs).length > 0
      );
    },
    run: async ({ store }) => {
      const snapshot = openSnapshot(store);
      if (snapshot === null) return;
      const { selection, playheadUs } = store.getState();
      for (const ref of splitTargets(snapshot, selection.clips, playheadUs)) {
        const latest = openSnapshot(store);
        if (latest === null) return;
        const result = buildSplit(latest, ref, playheadUs, store.newId());
        if (result.ok) await store.dispatchCommand(result.command);
      }
    },
  },
  {
    id: TIMELINE_COMMAND_IDS.duplicate,
    label: "Duplicate selected clips",
    group: "timeline",
    shortcuts: ["Mod+D"],
    isEnabled: ({ store }) =>
      anyOk(forEachSelected(store, (s, ref) => buildDuplicate(s, ref, "x"))),
    run: async ({ store }) => {
      const duplicates: ClipRef[] = [];
      for (const ref of store.getState().selection.clips) {
        const snapshot = openSnapshot(store);
        if (snapshot === null) return;
        const id = store.newId();
        const result = buildDuplicate(snapshot, ref, id);
        if (result.ok && (await store.dispatchCommand(result.command))) {
          duplicates.push({ trackId: ref.trackId, clipId: id });
        }
      }
      if (duplicates.length > 0) store.setSelection(duplicates);
    },
  },
  {
    id: TIMELINE_COMMAND_IDS.trimStart,
    label: "Trim clip start to playhead",
    group: "timeline",
    shortcuts: ["["],
    isEnabled: ({ store }) =>
      anyOk(
        forEachSelected(store, (s, ref) => buildTrim(s, ref, "start", store.getState().playheadUs)),
      ),
    run: ({ store }) =>
      dispatchAll(
        store,
        forEachSelected(store, (s, ref) => buildTrim(s, ref, "start", store.getState().playheadUs)),
      ),
  },
  {
    id: TIMELINE_COMMAND_IDS.trimEnd,
    label: "Trim clip end to playhead",
    group: "timeline",
    shortcuts: ["]"],
    isEnabled: ({ store }) =>
      anyOk(
        forEachSelected(store, (s, ref) => buildTrim(s, ref, "end", store.getState().playheadUs)),
      ),
    run: ({ store }) =>
      dispatchAll(
        store,
        forEachSelected(store, (s, ref) => buildTrim(s, ref, "end", store.getState().playheadUs)),
      ),
  },
  {
    id: TIMELINE_COMMAND_IDS.nudgeLeft,
    label: "Move selected clips one frame earlier",
    group: "timeline",
    shortcuts: ["Alt+ArrowLeft"],
    isEnabled: ({ store }) => anyOk(nudge(store, -NUDGE_US)),
    run: ({ store }) => dispatchAll(store, nudge(store, -NUDGE_US)),
  },
  {
    id: TIMELINE_COMMAND_IDS.nudgeRight,
    label: "Move selected clips one frame later",
    group: "timeline",
    shortcuts: ["Alt+ArrowRight"],
    isEnabled: ({ store }) => anyOk(nudge(store, NUDGE_US)),
    run: ({ store }) => dispatchAll(store, nudge(store, NUDGE_US)),
  },
  {
    id: TIMELINE_COMMAND_IDS.nudgeLeftLarge,
    label: "Move selected clips one second earlier",
    group: "timeline",
    shortcuts: ["Alt+Shift+ArrowLeft"],
    isEnabled: ({ store }) => anyOk(nudge(store, -LARGE_NUDGE_US)),
    run: ({ store }) => dispatchAll(store, nudge(store, -LARGE_NUDGE_US)),
  },
  {
    id: TIMELINE_COMMAND_IDS.nudgeRightLarge,
    label: "Move selected clips one second later",
    group: "timeline",
    shortcuts: ["Alt+Shift+ArrowRight"],
    isEnabled: ({ store }) => anyOk(nudge(store, LARGE_NUDGE_US)),
    run: ({ store }) => dispatchAll(store, nudge(store, LARGE_NUDGE_US)),
  },
  {
    id: TIMELINE_COMMAND_IDS.moveTrackUp,
    label: "Move selected clip to the track above",
    group: "timeline",
    shortcuts: ["Alt+ArrowUp"],
    isEnabled: ({ store }) => moveToAdjacentTrack(store, -1) !== null,
    run: async ({ store }) => {
      const result = moveToAdjacentTrack(store, -1);
      if (result?.ok !== true || result.command.type !== "move_clip") return;
      const { clipId, targetTrackId } = result.command;
      if (await store.dispatchCommand(result.command)) {
        store.setSelection([{ trackId: targetTrackId, clipId }]);
      }
    },
  },
  {
    id: TIMELINE_COMMAND_IDS.moveTrackDown,
    label: "Move selected clip to the track below",
    group: "timeline",
    shortcuts: ["Alt+ArrowDown"],
    isEnabled: ({ store }) => moveToAdjacentTrack(store, 1) !== null,
    run: async ({ store }) => {
      const result = moveToAdjacentTrack(store, 1);
      if (result?.ok !== true || result.command.type !== "move_clip") return;
      const { clipId, targetTrackId } = result.command;
      if (await store.dispatchCommand(result.command)) {
        store.setSelection([{ trackId: targetTrackId, clipId }]);
      }
    },
  },
  {
    id: TIMELINE_COMMAND_IDS.togglePlay,
    label: "Play",
    group: "playback",
    shortcuts: ["K"],
    pressed: ({ store }) => store.getState().preview.status === "playing",
    isEnabled: ({ store }) => {
      const snapshot = openSnapshot(store);
      return snapshot !== null && (activeVariantOf(snapshot)?.durationUs ?? 0) > 0;
    },
    run: ({ store }) =>
      store.setPreviewStatus(store.getState().preview.status === "playing" ? "paused" : "playing"),
  },
  {
    id: TIMELINE_COMMAND_IDS.stepBack,
    label: "Step back one frame",
    group: "playback",
    shortcuts: ["ArrowLeft"],
    isEnabled: ({ store }) => openSnapshot(store) !== null && store.getState().playheadUs > 0,
    run: ({ store }) => stepPlayhead(store, -NUDGE_US),
  },
  {
    id: TIMELINE_COMMAND_IDS.stepForward,
    label: "Step forward one frame",
    group: "playback",
    shortcuts: ["ArrowRight"],
    isEnabled: ({ store }) => openSnapshot(store) !== null,
    run: ({ store }) => stepPlayhead(store, NUDGE_US),
  },
  {
    id: TIMELINE_COMMAND_IDS.stepBackLarge,
    label: "Step back one second",
    group: "playback",
    shortcuts: ["Shift+ArrowLeft"],
    isEnabled: ({ store }) => openSnapshot(store) !== null && store.getState().playheadUs > 0,
    run: ({ store }) => stepPlayhead(store, -LARGE_NUDGE_US),
  },
  {
    id: TIMELINE_COMMAND_IDS.stepForwardLarge,
    label: "Step forward one second",
    group: "playback",
    shortcuts: ["Shift+ArrowRight"],
    isEnabled: ({ store }) => openSnapshot(store) !== null,
    run: ({ store }) => stepPlayhead(store, LARGE_NUDGE_US),
  },
  {
    id: TIMELINE_COMMAND_IDS.zoomIn,
    label: "Zoom in",
    group: "view",
    shortcuts: ["="],
    isEnabled: ({ store }) =>
      openSnapshot(store) !== null &&
      store.getState().timelineView.zoomIndex < ZOOM_LEVELS_PX_PER_SECOND.length - 1,
    run: ({ store }) => store.setZoom(store.getState().timelineView.zoomIndex + 1),
  },
  {
    id: TIMELINE_COMMAND_IDS.zoomOut,
    label: "Zoom out",
    group: "view",
    shortcuts: ["-"],
    isEnabled: ({ store }) =>
      openSnapshot(store) !== null && store.getState().timelineView.zoomIndex > 0,
    run: ({ store }) => store.setZoom(store.getState().timelineView.zoomIndex - 1),
  },
  {
    id: TIMELINE_COMMAND_IDS.toggleSnapping,
    label: "Snapping",
    group: "view",
    shortcuts: ["N"],
    pressed: ({ store }) => store.getState().timelineView.snapping,
    isEnabled: ({ store }) => openSnapshot(store) !== null,
    run: ({ store }) => store.setSnapping(!store.getState().timelineView.snapping),
  },
  {
    id: TIMELINE_COMMAND_IDS.addMarker,
    label: "Add marker at playhead",
    group: "timeline",
    shortcuts: ["M"],
    isEnabled: ({ store }) => openSnapshot(store) !== null,
    run: async ({ store }) => {
      const snapshot = openSnapshot(store);
      if (snapshot === null) return;
      await store.dispatchCommand({
        type: "set_marker",
        variantId: snapshot.activeVariantId,
        marker: { id: store.newId(), atUs: store.getState().playheadUs, label: "", color: "blue" },
      });
    },
  },
  {
    id: TIMELINE_COMMAND_IDS.nextMarker,
    label: "Go to next marker",
    group: "playback",
    shortcuts: ["Shift+M"],
    isEnabled: ({ store }) => adjacentMarkerUs(store, 1) !== null,
    run: ({ store }) => {
      const atUs = adjacentMarkerUs(store, 1);
      if (atUs !== null) store.setPlayhead(atUs);
    },
  },
  {
    id: TIMELINE_COMMAND_IDS.previousMarker,
    label: "Go to previous marker",
    group: "playback",
    shortcuts: ["Mod+Shift+M"],
    isEnabled: ({ store }) => adjacentMarkerUs(store, -1) !== null,
    run: ({ store }) => {
      const atUs = adjacentMarkerUs(store, -1);
      if (atUs !== null) store.setPlayhead(atUs);
    },
  },
];

/** The time of the nearest Marker after (1) or before (-1) the playhead, or null. */
function adjacentMarkerUs(store: EditorStore, direction: 1 | -1): number | null {
  const snapshot = openSnapshot(store);
  const variant = snapshot === null ? undefined : activeVariantOf(snapshot);
  if (variant === undefined) return null;
  const playheadUs = store.getState().playheadUs;
  const times = markersOf(variant).map((marker) => marker.atUs);
  const found =
    direction === 1
      ? times.find((atUs) => atUs > playheadUs)
      : times.reverse().find((atUs) => atUs < playheadUs);
  return found ?? null;
}
