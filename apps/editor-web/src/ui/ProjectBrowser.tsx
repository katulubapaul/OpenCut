import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import type { ProjectSummary } from "../api/responses.js";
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

export function ProjectBrowser() {
  const { store } = useEditor();
  const projects = useEditorState((state) => state.projects);
  const project = useEditorState((state) => state.project);
  const [name, setName] = useState("");
  const headingRef = useRef<HTMLHeadingElement>(null);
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

      <h3 id="recent-projects-heading">Recent projects</h3>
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
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
