import { BrandPanel } from "./BrandPanel.js";
import type { MicrophoneAccess } from "../audio/microphone.js";
import type { ScreenRecorderAccess } from "../recording/screen-recorder.js";
import { Children, useEffect, useRef, type CSSProperties, type ReactNode } from "react";

import type { ConnectionStatus } from "../api/event-client.js";
import type { PreviewEnvironment } from "../preview/preview-environment.js";
import { hasUnsavedChanges, type EditorState } from "../store/editor-store.js";
import { CaptionInspector } from "./CaptionInspector.js";
import { CommandBar } from "./CommandBar.js";
import { useEditorState } from "./editor-context.js";
import { ExportPanel } from "./ExportPanel.js";
import { Inspector, InspectorProvider, useInspector } from "./Inspector.js";
import { useTimelineHeight, WorkspaceSplitter } from "./WorkspaceSplitter.js";
import { ThemeToggle } from "./theme.js";
import { LayoutPanel } from "./LayoutPanel.js";
import { McpPanel } from "./McpPanel.js";
import { MediaBin } from "./MediaBin.js";
import { autosaveStatusView } from "./operation-status.js";
import { KeyboardHelp, PanelNavigation } from "./PanelNavigation.js";
import { PlanDrawer } from "./PlanDrawer.js";
import { PreviewMonitor } from "./PreviewMonitor.js";
import { Timeline } from "./Timeline.js";
import { AudioPanel } from "./AudioPanel.js";
import { ClipPanel } from "./ClipPanel.js";
import { MarkersPanel } from "./MarkersPanel.js";
import { BlurPanel } from "./BlurPanel.js";
import { ZoomPanel } from "./ZoomPanel.js";
import { AnnotatePanel } from "./AnnotatePanel.js";
import { RecordPanel } from "./RecordPanel.js";
import { TextPanel } from "./TextPanel.js";
import { TranscriptPanel } from "./TranscriptPanel.js";
import { TransitionsPanel } from "./TransitionsPanel.js";

export { formatTimecode } from "./timecode.js";

export function saveStatusText(state: EditorState): string {
  switch (state.save.status) {
    case "saving":
      return "Saving…";
    case "failed":
      return `Save failed: ${state.save.error?.message ?? "unknown error"}`;
    default:
      return hasUnsavedChanges(state) ? "Unsaved changes" : "All changes saved";
  }
}

const AUTOSAVE_FAILURE_TEXT: Readonly<Record<string, string>> = {
  STORAGE_FULL: "the disk is full",
  STORAGE_PERMISSION_DENIED: "OpenCut cannot write to the project folder",
};

export function autosaveStatusText(state: EditorState): string {
  const { status, failureCode } = state.autosave;
  switch (status) {
    case "pending":
      return "Autosave pending";
    case "saving":
      return "Autosaving…";
    case "saved":
      return "Autosaved";
    case "failed": {
      const reason =
        (failureCode === null ? undefined : AUTOSAVE_FAILURE_TEXT[failureCode]) ??
        "the snapshot could not be written";
      return `Autosave failed because ${reason}. Your edits are kept and autosave will retry.`;
    }
    default:
      return "Autosave on";
  }
}

const CONNECTION_TEXT: Record<ConnectionStatus, string> = {
  idle: "Live updates not connected",
  connecting: "Connecting to live updates…",
  open: "Live updates connected",
  reconnecting: "Live updates lost, reconnecting…",
  unauthorized: "Live updates stopped: session expired. Relaunch OpenCut.",
  closed: "Live updates closed",
};

export function EditorShell({
  previewEnvironment,
  microphone,
  screenRecorder,
}: {
  previewEnvironment?: PreviewEnvironment | undefined;
  microphone?: MicrophoneAccess | undefined;
  screenRecorder?: ScreenRecorderAccess | undefined;
}) {
  const state = useEditorState((current) => current);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const snapshot = state.project.snapshot;

  useEffect(() => {
    headingRef.current?.focus();
  }, [snapshot?.projectId]);

  if (snapshot === null) return null;
  const busyLabels = state.pendingOperations.map((operation) => operation.label);
  const saveText = saveStatusText(state);
  const saveTone =
    state.save.status === "failed"
      ? "danger"
      : state.save.status === "saving" || hasUnsavedChanges(state)
        ? "pending"
        : "ok";
  const connectionTone =
    state.connection === "open"
      ? "ok"
      : state.connection === "unauthorized" || state.connection === "closed"
        ? "danger"
        : "pending";

  return (
    <InspectorProvider>
      <div className="editor-shell" aria-busy={state.pendingOperations.length > 0}>
        <PanelNavigation />
        <header className="topbar">
          <div className="topbar-start">
            <h1 className="brand">
              <span className="brand-mark" aria-hidden="true" />
              OpenCut
            </h1>
            <span className="topbar-divider" aria-hidden="true" />
            <h2 ref={headingRef} tabIndex={-1} className="project-title">
              {snapshot.name}
            </h2>
          </div>
          <CommandBar label="Project and history" groups={["project", "history"]} display="icons" />
          <div className="topbar-end">
            <p
              role="status"
              aria-live="polite"
              data-testid="save-status"
              className="chip"
              data-tone={saveTone}
            >
              {saveText}
            </p>
            <p
              role="status"
              aria-live="polite"
              data-testid="connection-status"
              className="chip chip-quiet"
              data-tone={connectionTone}
            >
              {CONNECTION_TEXT[state.connection]}
            </p>
            <KeyboardHelp />
            <ThemeToggle />
          </div>
        </header>

        <Workspace>
          <div className="workspace-media">
            <MediaBin />
          </div>
          <div className="workspace-preview">
            <PreviewMonitor environment={previewEnvironment} />
          </div>
          <Inspector
            panels={{
              transcript: <TranscriptPanel />,
              record: <RecordPanel recorder={screenRecorder} />,
              caption: <CaptionInspector />,
              text: <TextPanel />,
              audio: <AudioPanel microphone={microphone} />,
              clip: <ClipPanel />,
              markers: <MarkersPanel />,
              blur: <BlurPanel />,
              zoom: <ZoomPanel />,
              annotate: <AnnotatePanel />,
              transitions: <TransitionsPanel />,
              layout: <LayoutPanel />,
              brand: <BrandPanel />,
              plan: <PlanDrawer />,
              mcp: <McpPanel />,
              export: <ExportPanel />,
            }}
          />
          <div className="workspace-timeline">
            <Timeline />
          </div>
        </Workspace>

        <footer className="statusbar">
          <p
            role="status"
            aria-live="polite"
            data-testid="autosave-status"
            data-tone={autosaveStatusView(state.autosave.status).tone}
          >
            {autosaveStatusText(state)}
          </p>
          <p role="status" aria-live="polite" data-testid="activity-status">
            {busyLabels.length > 0 ? `Working: ${busyLabels.join(", ")}` : "Idle"}
          </p>
          <p
            role="status"
            aria-live="polite"
            data-testid="edit-announcement"
            className="statusbar-grow"
          >
            {state.editAnnouncement ?? ""}
          </p>
          <p>
            Revision {snapshot.revision}
            {state.pendingEdits > 0 ? ` (${String(state.pendingEdits)} pending)` : ""}
          </p>
        </footer>
      </div>
    </InspectorProvider>
  );
}

function Workspace({ children }: { children: ReactNode }) {
  const layout = useInspector();
  const [pct, setPct] = useTimelineHeight();
  const kids = Children.toArray(children);
  // The splitter sits between the upper areas and the Timeline (the last child).
  const timeline = kids.pop();
  return (
    <main
      className="workspace"
      data-focus-preview={layout?.focusPreview === true}
      style={{ "--timeline-height": `${String(pct)}%` } as CSSProperties}
    >
      {kids}
      <WorkspaceSplitter pct={pct} onChange={setPct} />
      {timeline}
    </main>
  );
}
