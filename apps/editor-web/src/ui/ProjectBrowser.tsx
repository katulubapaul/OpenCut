import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import type { ProjectSummary, TrashedProjectSummary } from "../api/responses.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { Icon } from "./icons.js";
import { RecoveryPrompt } from "./RecoveryPrompt.js";

/** "just now", "5 minutes ago", "yesterday"; a date for anything older than a week. */
export function formatUpdatedAt(iso: string, now: Date = new Date()): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const seconds = Math.round((now.getTime() - date.getTime()) / 1000);
  if (seconds < 45) return "just now";
  const relative = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return relative.format(-minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (hours < 24) return relative.format(-hours, "hour");
  const days = Math.round(hours / 24);
  if (days < 7) return relative.format(-days, "day");
  return date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** A Project's length for a card: "0:42", "12:05", "1:02:03". */
export function formatLength(durationUs: number): string {
  const total = Math.floor(durationUs / 1_000_000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${String(hours)}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${String(minutes)}:${seconds}`;
}

function cardDetails(item: ProjectSummary): string {
  const files =
    item.assetCount === 0
      ? "No media"
      : `${String(item.assetCount)} media file${item.assetCount === 1 ? "" : "s"}`;
  return item.durationUs > 0 ? `${files} · ${formatLength(item.durationUs)}` : files;
}

function ProjectCover({ item }: { item: ProjectSummary }) {
  const { store } = useEditor();
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (item.coverAssetId === null) return;
    let current = true;
    void store.projectThumbnailUrl(item.projectId, item.coverAssetId).then((link) => {
      if (current) setUrl(link);
    });
    return () => {
      current = false;
    };
  }, [store, item.projectId, item.coverAssetId]);
  const initial = item.name.trim().charAt(0).toUpperCase() || "?";
  return (
    <span className="project-cover" aria-hidden="true">
      {url !== null && !failed ? (
        <img src={url} alt="" onError={() => setFailed(true)} />
      ) : (
        <span className="project-cover-initial">{initial}</span>
      )}
      {item.durationUs > 0 ? (
        <span className="project-cover-duration">{formatLength(item.durationUs)}</span>
      ) : null}
    </span>
  );
}

/** What deleting a trashed Project removes, for its confirmation. */
export function deletionWarning(item: TrashedProjectSummary): string {
  const plural = (count: number, word: string) =>
    `${String(count)} ${word}${count === 1 ? "" : "s"}`;
  const extras = [
    item.exportCount === 0
      ? null
      : `${plural(item.exportCount, "exported video")} saved by OpenCut`,
    item.recordingCount === 0 ? null : plural(item.recordingCount, "voice-over recording"),
  ].filter((part) => part !== null);
  const deleted =
    extras.length === 0
      ? "Its edits, history, and preview copies"
      : `Its edits, history, and preview copies, and ${extras.join(" and ")}`;
  return `${deleted} will be deleted. Your original media files are kept. This cannot be undone.`;
}

function TrashItem({ item, onDone }: { item: TrashedProjectSummary; onDone: () => void }) {
  const { store } = useEditor();
  const [confirming, setConfirming] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const deleteRef = useRef<HTMLButtonElement>(null);
  const questionId = useId();
  const warningId = useId();

  useEffect(() => {
    if (confirming) cancelRef.current?.focus();
  }, [confirming]);

  async function run(action: () => Promise<{ message: string } | null>): Promise<void> {
    setWorking(true);
    setError(null);
    const failure = await action();
    setWorking(false);
    if (failure === null) {
      onDone();
    } else {
      setConfirming(false);
      setError(failure.message);
    }
  }

  function cancel(): void {
    setConfirming(false);
    // The confirmation's buttons are gone; return focus to the button that opened it.
    queueMicrotask(() => deleteRef.current?.focus());
  }

  return (
    <li className="trash-item">
      <div className="trash-item-text">
        <p className="trash-item-name">{item.name}</p>
        <p className="project-card-meta">
          {cardDetails(item)}. Moved to the trash {formatUpdatedAt(item.trashedAt)}.
        </p>
      </div>
      {confirming ? (
        <div
          role="group"
          aria-labelledby={questionId}
          aria-describedby={warningId}
          className="trash-confirm"
        >
          <p id={questionId} className="trash-confirm-question">
            Delete {item.name} permanently?
          </p>
          <p id={warningId}>{deletionWarning(item)}</p>
          <div className="trash-actions">
            <button
              type="button"
              className="danger-button"
              disabled={working}
              aria-busy={working}
              onClick={() => void run(() => store.deleteProjectPermanently(item.projectId))}
            >
              <Icon name="trash" />
              {working ? "Deleting…" : "Delete permanently"}
            </button>
            <button type="button" ref={cancelRef} disabled={working} onClick={cancel}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <div className="trash-actions">
          <button
            type="button"
            disabled={working}
            aria-label={`Restore ${item.name}`}
            onClick={() => void run(() => store.restoreProject(item.projectId))}
          >
            <Icon name="undo" />
            Restore
          </button>
          <button
            type="button"
            ref={deleteRef}
            disabled={working}
            aria-label={`Delete ${item.name} permanently`}
            onClick={() => setConfirming(true)}
          >
            <Icon name="trash" />
            Delete permanently
          </button>
        </div>
      )}
      {error !== null ? (
        <p role="alert" className="inline-alert">
          {error}
        </p>
      ) : null}
    </li>
  );
}

function TrashSection() {
  const { store } = useEditor();
  const trash = useEditorState((state) => state.trash);
  const [open, setOpen] = useState(false);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const listId = useId();

  useEffect(() => {
    // Loaded with the Project list, so the button can show how many are in the trash.
    void store.loadTrash();
  }, [store]);

  const count = trash.items.length;
  return (
    <section aria-labelledby={`${listId}-heading`} className="trash-section">
      <h3 id={`${listId}-heading`} className="visually-hidden">
        Trash
      </h3>
      <button
        type="button"
        ref={toggleRef}
        className="trash-toggle"
        aria-expanded={open}
        aria-controls={listId}
        onClick={() => {
          if (!open) void store.loadTrash();
          setOpen(!open);
        }}
      >
        <Icon name="trash" />
        {count === 0 ? "Trash" : `Trash (${String(count)})`}
      </button>
      <div id={listId} hidden={!open}>
        <p className="hint">
          Projects in the trash stay here until you restore them or delete them permanently.
          Deleting a project never deletes your original media files.
        </p>
        {trash.status === "error" && trash.error !== null ? (
          <div role="alert" className="inline-alert">
            <p>The trash could not be loaded. {trash.error.message}</p>
            <button type="button" onClick={() => void store.loadTrash()}>
              Retry loading the trash
            </button>
          </div>
        ) : null}
        {trash.status === "ready" && count === 0 ? <p>The trash is empty.</p> : null}
        {count > 0 ? (
          <ul aria-label="Projects in the trash" className="trash-list">
            {trash.items.map((item) => (
              <TrashItem
                key={item.projectId}
                item={item}
                onDone={() => toggleRef.current?.focus()}
              />
            ))}
          </ul>
        ) : null}
      </div>
    </section>
  );
}

export function ProjectBrowser() {
  const { store } = useEditor();
  const projects = useEditorState((state) => state.projects);
  const project = useEditorState((state) => state.project);
  const trashAnnouncement = useEditorState((state) => state.trash.announcement);
  const [name, setName] = useState("");
  const [trashError, setTrashError] = useState<string | null>(null);
  const [trashing, setTrashing] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const recentRef = useRef<HTMLHeadingElement>(null);
  const nameId = useId();
  const nameHintId = useId();
  const baseId = useId();

  const busy = project.status === "loading";
  const creating = busy && project.requestedProjectId === null;
  const trimmedName = name.trim();

  useEffect(() => {
    // Reload on every visit, so projects created or renamed since the last visit appear.
    if (store.getState().projects.status !== "loading") void store.loadProjects();
    headingRef.current?.focus();
  }, [store]);

  async function moveToTrash(item: ProjectSummary): Promise<void> {
    setTrashing(item.projectId);
    setTrashError(null);
    const failure = await store.trashProject(item.projectId);
    setTrashing(null);
    if (failure === null) {
      // The card is gone; keep focus in the list's neighbourhood.
      recentRef.current?.focus();
    } else {
      setTrashError(`${item.name} was not moved to the trash. ${failure.message}`);
    }
  }

  function onCreate(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (trimmedName.length === 0 || busy) return;
    void store.createProject(trimmedName);
  }

  return (
    <section aria-labelledby="project-browser-heading" className="project-browser">
      <header className="project-browser-header">
        <h2 id="project-browser-heading" ref={headingRef} tabIndex={-1}>
          Projects
        </h2>
        <p className="project-browser-intro">
          Edit lessons on this computer. Your media files are never changed.
        </p>
      </header>

      <RecoveryPrompt />

      <form onSubmit={onCreate} aria-label="Create project" className="project-create">
        <label htmlFor={nameId}>Project name</label>
        <input
          id={nameId}
          name="projectName"
          value={name}
          maxLength={512}
          required
          placeholder="Fractions, lesson 1"
          aria-describedby={nameHintId}
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
        />
        <button type="submit" disabled={busy || trimmedName.length === 0} aria-busy={creating}>
          <Icon name="plus" />
          {creating ? "Creating project…" : "Create project"}
        </button>
        <p id={nameHintId} className="hint">
          A new project starts with an empty 16:9 timeline. You can add a vertical version later.
        </p>
      </form>

      {busy ? <p role="status">{creating ? "Creating project…" : "Opening project…"}</p> : null}

      {project.status === "error" && project.error !== null ? (
        <div role="alert" className="inline-alert">
          <p>
            {project.requestedProjectId === null
              ? "The project could not be created."
              : "The project could not be opened."}{" "}
            {project.error.message}
          </p>
          {project.requestedProjectId !== null ? (
            <button
              type="button"
              onClick={() => void store.openProject(project.requestedProjectId ?? "")}
            >
              Try opening again
            </button>
          ) : null}
        </div>
      ) : null}

      <p role="status" className="visually-hidden">
        {trashAnnouncement}
      </p>

      <h3 id="recent-projects-heading" ref={recentRef} tabIndex={-1}>
        Recent projects
      </h3>
      {trashError !== null ? (
        <p role="alert" className="inline-alert">
          {trashError}
        </p>
      ) : null}
      {projects.status === "loading" ? <p role="status">Loading projects…</p> : null}
      {projects.status === "error" && projects.error !== null ? (
        <div role="alert" className="inline-alert">
          <p>Projects could not be loaded. {projects.error.message}</p>
          <button type="button" onClick={() => void store.loadProjects()}>
            Retry loading projects
          </button>
        </div>
      ) : null}
      {projects.status === "ready" && projects.items.length === 0 ? (
        <div className="empty-state">
          <Icon name="film" />
          <p>No projects yet. Name your first project above to start.</p>
        </div>
      ) : null}
      {projects.items.length > 0 ? (
        <ul aria-labelledby="recent-projects-heading" className="project-grid">
          {projects.items.map((item) => {
            const detailsId = `${baseId}-${item.projectId}`;
            return (
              <li key={item.projectId} className="project-card">
                <ProjectCover item={item} />
                {/* The button covers the whole card (see CSS); its name is the project's. */}
                <button
                  type="button"
                  className="project-card-open"
                  disabled={busy}
                  aria-label={`Open ${item.name}`}
                  aria-describedby={detailsId}
                  onClick={() => void store.openProject(item.projectId)}
                >
                  {item.name}
                </button>
                <p className="project-card-meta" id={detailsId}>
                  {cardDetails(item)}. Updated {formatUpdatedAt(item.updatedAt)}.
                </p>
                <button
                  type="button"
                  className="project-card-trash"
                  disabled={busy || trashing !== null}
                  aria-label={`Move ${item.name} to the trash`}
                  title="Move to trash"
                  onClick={() => void moveToTrash(item)}
                >
                  <Icon name="trash" />
                </button>
              </li>
            );
          })}
        </ul>
      ) : null}

      <TrashSection />
    </section>
  );
}
