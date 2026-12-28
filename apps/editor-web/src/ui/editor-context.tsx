import { createContext, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";

import type { CommandRegistry } from "../commands/command-registry.js";
import type { CommandContext } from "../commands/core-commands.js";
import type { EditorState, EditorStore } from "../store/editor-store.js";

interface EditorContextValue {
  store: EditorStore;
  registry: CommandRegistry<CommandContext>;
  commandContext: CommandContext;
  isApple: boolean;
}

const EditorContext = createContext<EditorContextValue | null>(null);

export interface EditorProviderProps {
  store: EditorStore;
  registry: CommandRegistry<CommandContext>;
  isApple: boolean;
  children: ReactNode;
}

export function EditorProvider({ store, registry, isApple, children }: EditorProviderProps) {
  const value = useMemo(
    () => ({ store, registry, isApple, commandContext: { store } }),
    [store, registry, isApple],
  );
  return <EditorContext.Provider value={value}>{children}</EditorContext.Provider>;
}

export function useEditor(): EditorContextValue {
  const value = useContext(EditorContext);
  if (value === null) throw new Error("useEditor must be used inside an EditorProvider");
  return value;
}

/**
 * Subscribes to the central store. Selectors must return values already held in state
 * (or primitives) so React can compare snapshots by reference.
 */
export function useEditorState<T>(selector: (state: EditorState) => T): T {
  const { store } = useEditor();
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getState()),
    () => selector(store.getState()),
  );
}
