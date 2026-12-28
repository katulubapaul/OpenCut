import {
  activeVariant,
  canRedo,
  canUndo,
  isSaving,
  type EditorStore,
} from "../store/editor-store.js";
import {
  createCommandRegistry,
  type CommandDefinition,
  type CommandRegistry,
} from "./command-registry.js";
import { TIMELINE_COMMANDS } from "./timeline-commands.js";

export interface CommandContext {
  store: EditorStore;
}

export const CORE_COMMAND_IDS = {
  save: "project.save",
  close: "project.close",
  undo: "history.undo",
  redo: "history.redo",
  deleteSelection: "timeline.deleteSelection",
  goToStart: "playback.goToStart",
  goToEnd: "playback.goToEnd",
} as const;

function projectReady({ store }: CommandContext): boolean {
  const { project } = store.getState();
  return project.status === "ready" && project.snapshot !== null;
}

export const CORE_COMMANDS: readonly CommandDefinition<CommandContext>[] = [
  {
    id: CORE_COMMAND_IDS.save,
    label: "Save project",
    group: "project",
    shortcuts: ["Mod+S"],
    allowInEditableTarget: true,
    isEnabled: (context) => projectReady(context) && !isSaving(context.store.getState()),
    run: ({ store }) => store.save(),
  },
  {
    id: CORE_COMMAND_IDS.close,
    label: "Close project",
    group: "project",
    shortcuts: [],
    isEnabled: projectReady,
    run: ({ store }) => store.closeProject(),
  },
  {
    id: CORE_COMMAND_IDS.undo,
    label: "Undo",
    group: "history",
    shortcuts: ["Mod+Z"],
    isEnabled: ({ store }) => canUndo(store.getState()),
    run: ({ store }) => store.undo(),
  },
  {
    id: CORE_COMMAND_IDS.redo,
    label: "Redo",
    group: "history",
    shortcuts: ["Mod+Shift+Z", "Mod+Y"],
    isEnabled: ({ store }) => canRedo(store.getState()),
    run: ({ store }) => store.redo(),
  },
  {
    id: CORE_COMMAND_IDS.deleteSelection,
    label: "Delete selected clips",
    group: "timeline",
    shortcuts: ["Delete", "Backspace"],
    isEnabled: (context) =>
      projectReady(context) && context.store.getState().selection.clips.length > 0,
    run: async ({ store }) => {
      const state = store.getState();
      const snapshot = state.project.snapshot;
      if (snapshot === null) return;
      for (const ref of state.selection.clips) {
        await store.dispatchCommand({
          type: "delete_clip",
          variantId: snapshot.activeVariantId,
          trackId: ref.trackId,
          clipId: ref.clipId,
        });
      }
    },
  },
  {
    id: CORE_COMMAND_IDS.goToStart,
    label: "Go to start",
    group: "playback",
    shortcuts: ["Home"],
    isEnabled: projectReady,
    run: ({ store }) => store.setPlayhead(0),
  },
  {
    id: CORE_COMMAND_IDS.goToEnd,
    label: "Go to end",
    group: "playback",
    shortcuts: ["End"],
    isEnabled: projectReady,
    run: ({ store }) =>
      store.setPlayhead(activeVariant(store.getState().project.snapshot)?.durationUs ?? 0),
  },
];

export function createCoreCommandRegistry(): CommandRegistry<CommandContext> {
  return createCommandRegistry([...CORE_COMMANDS, ...TIMELINE_COMMANDS]);
}
