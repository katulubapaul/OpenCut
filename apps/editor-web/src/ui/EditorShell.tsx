import { useEffect, useRef } from "react";

import type { ConnectionStatus } from "../api/event-client.js";
import { activeVariant, hasUnsavedChanges, type EditorState } from "../store/editor-store.js";
import { CommandBar } from "./CommandBar.js";
import { useEditorState } from "./editor-context.js";

export function formatTimecode(timeUs: number): string {
  const totalMs = Math.floor(timeUs / 1000);
  const minutes = Math.floor(totalMs / 60_000);
  const seconds = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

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

export function EditorShell() {
  const state = useEditorState((current) => current);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const snapshot = state.project.snapshot;

  useEffect(() => {
    headingRef.current?.focus();
  }, [snapshot?.projectId]);

  if (snapshot === null) return null;
  const variant = activeVariant(snapshot);
  const tracks = variant?.tracks ?? [];
  const busyLabels = state.pendingOperations.map((operation) => operation.label);

  return (
    <div className="editor-shell" aria-busy={state.pendingOperations.length > 0}>
      <header className="editor-header">
        <h2 ref={headingRef} tabIndex={-1}>
          {snapshot.name}
        </h2>
        <CommandBar label="Project and history" groups={["project", "history"]} />
      </header>

      <div className="status-bar">
        <p role="status" aria-live="polite" data-testid="save-status">
          {saveStatusText(state)}
        </p>
        <p role="status" aria-live="polite" data-testid="autosave-status">
          {autosaveStatusText(state)}
        </p>
        <p role="status" aria-live="polite" data-testid="connection-status">
          {CONNECTION_TEXT[state.connection]}
        </p>
        <p role="status" aria-live="polite" data-testid="activity-status">
          {busyLabels.length > 0 ? `Working: ${busyLabels.join(", ")}` : "Idle"}
        </p>
        <p>Revision {snapshot.revision}</p>
      </div>

      <main className="editor-workspace">
        <section aria-labelledby="media-bin-heading">
          <h3 id="media-bin-heading">Media bin</h3>
          <p>{Object.keys(snapshot.assets).length} source assets</p>
        </section>

        <section aria-labelledby="preview-heading" data-preview-epoch={state.previewEpoch}>
          <h3 id="preview-heading">Preview</h3>
          <p>
            {variant?.aspectRatio ?? "16:9"} canvas, playhead {formatTimecode(state.playheadUs)} of{" "}
            {formatTimecode(variant?.durationUs ?? 0)}
          </p>
          <CommandBar label="Playback" groups={["playback"]} />
        </section>

        <section aria-labelledby="timeline-heading">
          <h3 id="timeline-heading">Timeline</h3>
          {tracks.length === 0 ? (
            <p>The timeline is empty. Add media to start editing.</p>
          ) : (
            <ul aria-label="Tracks">
              {tracks.map((track) => (
                <li key={track.id}>
                  {track.kind} track, {track.clips.length} clips
                </li>
              ))}
            </ul>
          )}
          <CommandBar label="Timeline" groups={["timeline"]} />
        </section>

        <section aria-labelledby="transcript-heading">
          <h3 id="transcript-heading">Transcript</h3>
          <p>{Object.keys(snapshot.transcripts).length} transcripts</p>
        </section>
      </main>
    </div>
  );
}
