import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { useEditor, useEditorState } from "./editor-context.js";
import { RecoveryPrompt } from "./RecoveryPrompt.js";

function formatUpdatedAt(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
}

export function ProjectBrowser() {
  const { store } = useEditor();
  const projects = useEditorState((state) => state.projects);
  const project = useEditorState((state) => state.project);
  const [name, setName] = useState("");
  const headingRef = useRef<HTMLHeadingElement>(null);
  const nameId = useId();
  const nameHintId = useId();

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
      <h2 id="project-browser-heading" ref={headingRef} tabIndex={-1}>
        Projects
      </h2>

      <RecoveryPrompt />

      <form onSubmit={onCreate} aria-label="Create project">
        <label htmlFor={nameId}>Project name</label>
        <input
          id={nameId}
          name="projectName"
          value={name}
          maxLength={512}
          required
          aria-describedby={nameHintId}
          disabled={busy}
          onChange={(event) => setName(event.target.value)}
        />
        <p id={nameHintId} className="hint">
          A new project starts with an empty 16:9 timeline.
        </p>
        <button type="submit" disabled={busy || trimmedName.length === 0} aria-busy={creating}>
          {creating ? "Creating project…" : "Create project"}
        </button>
      </form>

      {busy ? <p role="status">{creating ? "Creating project…" : "Opening project…"}</p> : null}

      {project.status === "error" && project.error !== null ? (
        <div role="alert">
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
        <div role="alert">
          <p>Projects could not be loaded. {projects.error.message}</p>
          <button type="button" onClick={() => void store.loadProjects()}>
            Retry loading projects
          </button>
        </div>
      ) : null}
      {projects.status === "ready" && projects.items.length === 0 ? <p>No projects yet.</p> : null}
      {projects.items.length > 0 ? (
        <ul aria-labelledby="recent-projects-heading">
          {projects.items.map((item) => (
            <li key={item.projectId}>
              <button
                type="button"
                disabled={busy}
                aria-label={`Open ${item.name}`}
                onClick={() => void store.openProject(item.projectId)}
              >
                {item.name}
              </button>{" "}
              <span>Updated {formatUpdatedAt(item.updatedAt)}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
