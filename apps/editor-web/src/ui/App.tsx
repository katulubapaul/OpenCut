import { lazy, Suspense, useEffect } from "react";

import type { CommandRegistry } from "../commands/command-registry.js";
import type { CommandContext } from "../commands/core-commands.js";
import type { MicrophoneAccess } from "../audio/microphone.js";
import type { ScreenRecorderAccess } from "../recording/screen-recorder.js";
import type { PreviewEnvironment } from "../preview/preview-environment.js";
import type { EditorStore } from "../store/editor-store.js";
import { EditorProvider, useEditorState } from "./editor-context.js";
import { ErrorBanner } from "./ErrorBanner.js";
import { ProjectBrowser } from "./ProjectBrowser.js";
import { ThemeToggle } from "./theme.js";
import { useKeyboardShortcuts } from "./use-keyboard-shortcuts.js";

/*
 * The editor is a separate download: the project list shows without it, and it is
 * fetched in the background as soon as the list is up, so opening a project rarely waits.
 */
const loadEditorShell = () => import("./EditorShell.js");
const EditorShell = lazy(async () => ({ default: (await loadEditorShell()).EditorShell }));

export interface AppProps {
  store: EditorStore;
  registry: CommandRegistry<CommandContext>;
  isApple: boolean;
  keyboardTarget: Pick<Window, "addEventListener" | "removeEventListener">;
  /** Browser services for Preview. Defaults to the real browser. */
  previewEnvironment?: PreviewEnvironment | undefined;
  /** The microphone for voice-overs. Defaults to the browser's. */
  microphone?: MicrophoneAccess | undefined;
  /** Screen recording for the Record tab. Defaults to the browser's. */
  screenRecorder?: ScreenRecorderAccess | undefined;
}

function AppShell({
  keyboardTarget,
  previewEnvironment,
  microphone,
  screenRecorder,
}: Pick<AppProps, "keyboardTarget" | "previewEnvironment" | "microphone" | "screenRecorder">) {
  useKeyboardShortcuts(keyboardTarget);
  const projectReady = useEditorState((state) => state.project.status === "ready");
  useEffect(() => {
    void loadEditorShell();
  }, []);

  return (
    <div className="app-shell" data-view={projectReady ? "editor" : "projects"}>
      {projectReady ? (
        <Suspense
          fallback={
            <p role="status" className="editor-loading">
              Opening the editor…
            </p>
          }
        >
          <EditorShell
            previewEnvironment={previewEnvironment}
            microphone={microphone}
            screenRecorder={screenRecorder}
          />
        </Suspense>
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

export function App({
  store,
  registry,
  isApple,
  keyboardTarget,
  previewEnvironment,
  microphone,
  screenRecorder,
}: AppProps) {
  return (
    <EditorProvider store={store} registry={registry} isApple={isApple}>
      <AppShell
        keyboardTarget={keyboardTarget}
        previewEnvironment={previewEnvironment}
        microphone={microphone}
        screenRecorder={screenRecorder}
      />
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
