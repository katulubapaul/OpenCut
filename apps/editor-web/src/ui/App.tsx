import type { CommandRegistry } from "../commands/command-registry.js";
import type { CommandContext } from "../commands/core-commands.js";
import type { PreviewEnvironment } from "../preview/preview-environment.js";
import type { EditorStore } from "../store/editor-store.js";
import { EditorProvider, useEditorState } from "./editor-context.js";
import { EditorShell } from "./EditorShell.js";
import { ErrorBanner } from "./ErrorBanner.js";
import { ProjectBrowser } from "./ProjectBrowser.js";
import { ThemeToggle } from "./theme.js";
import { useKeyboardShortcuts } from "./use-keyboard-shortcuts.js";

export interface AppProps {
  store: EditorStore;
  registry: CommandRegistry<CommandContext>;
  isApple: boolean;
  keyboardTarget: Pick<Window, "addEventListener" | "removeEventListener">;
  /** Browser services for Preview. Defaults to the real browser. */
  previewEnvironment?: PreviewEnvironment | undefined;
}

function AppShell({
  keyboardTarget,
  previewEnvironment,
}: Pick<AppProps, "keyboardTarget" | "previewEnvironment">) {
  useKeyboardShortcuts(keyboardTarget);
  const projectReady = useEditorState((state) => state.project.status === "ready");

  return (
    <div className="app-shell" data-view={projectReady ? "editor" : "projects"}>
      {projectReady ? (
        <EditorShell previewEnvironment={previewEnvironment} />
      ) : (
        <>
          <header className="topbar">
            <div className="topbar-start">
              <h1 className="brand">
                <span className="brand-mark" aria-hidden="true" />
                OpenCut
              </h1>
            </div>
            <div className="topbar-end">
              <ThemeToggle />
            </div>
          </header>
          <ProjectBrowser />
        </>
      )}
      <ErrorBanner />
    </div>
  );
}

export function App({ store, registry, isApple, keyboardTarget, previewEnvironment }: AppProps) {
  return (
    <EditorProvider store={store} registry={registry} isApple={isApple}>
      <AppShell keyboardTarget={keyboardTarget} previewEnvironment={previewEnvironment} />
    </EditorProvider>
  );
}

export function MissingSessionNotice() {
  return (
    <div className="app-shell" role="alert">
      <h1>OpenCut</h1>
      <p>
        This editor window has no valid session. Close it and relaunch OpenCut so the local service
        can open a new authorized window.
      </p>
    </div>
  );
}
