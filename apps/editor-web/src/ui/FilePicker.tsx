import type { FileEntryV1, FileListingResponseV1 } from "@opencut/contracts";
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";

import { useEditor } from "./editor-context.js";
import { Icon } from "./icons.js";

/*
 * Choosing files to import by browsing folders. The browser cannot tell a page where a
 * file lives, so the listing comes from the Local Service, which shows only the folders
 * OpenCut may import from. A modal dialog: focus moves in when it opens, Tab stays
 * inside, Escape closes it, and focus returns to the button that opened it.
 */

export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unit] ?? "TB"}`;
}

const FOCUSABLE =
  'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

type Load =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly listing: FileListingResponseV1 }
  | { readonly status: "error"; readonly message: string; readonly path: string | null };

export function FilePicker({
  onImport,
  onClose,
}: {
  onImport: (paths: string[]) => void;
  onClose: () => void;
}) {
  const { store } = useEditor();
  const [load, setLoad] = useState<Load>({ status: "loading" });
  const [chosen, setChosen] = useState<ReadonlyMap<string, FileEntryV1>>(new Map());
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const titleId = useId();
  const statusId = useId();
  const request = useRef(0);

  function open(path: string | null): void {
    const id = ++request.current;
    setLoad({ status: "loading" });
    void store.listFiles(path).then((result) => {
      // A slower answer for a folder the Creator already left is ignored.
      if (id !== request.current) return;
      setLoad(
        result.ok
          ? { status: "ready", listing: result.listing }
          : { status: "error", message: result.message, path },
      );
    });
  }

  useEffect(() => {
    open(null);
    titleRef.current?.focus();
    // Runs once, when the dialog opens.
  }, []);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    // Keep editor shortcuts (play, delete, arrows) from acting behind the dialog.
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== "Tab") return;
    const focusable = [...(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
    const first = focusable[0];
    const last = focusable.at(-1);
    if (first === undefined || last === undefined) return;
    if (
      event.shiftKey &&
      (document.activeElement === first || document.activeElement === titleRef.current)
    ) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function toggle(entry: FileEntryV1): void {
    setChosen((current) => {
      const next = new Map(current);
      if (next.has(entry.path)) next.delete(entry.path);
      else next.set(entry.path, entry);
      return next;
    });
  }

  const listing = load.status === "ready" ? load.listing : null;
  const folders = listing?.entries.filter((entry) => entry.kind === "directory") ?? [];
  const media =
    listing?.entries.filter((entry) => entry.kind === "file" && entry.media !== null) ?? [];
  const otherFiles =
    listing?.entries.filter((entry) => entry.kind === "file" && entry.media === null).length ?? 0;
  const count = chosen.size;

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={statusId}
        className="modal file-picker"
        onKeyDown={onKeyDown}
      >
        <header className="modal-header">
          <h3 id={titleId} ref={titleRef} tabIndex={-1}>
            Choose media files
          </h3>
          <button type="button" className="icon-button" onClick={onClose} title="Close">
            <Icon name="x" />
            <span className="visually-hidden">Close</span>
          </button>
        </header>

        <nav aria-label="Folder" className="file-picker-location">
          <button
            type="button"
            disabled={listing === null || listing.path === null}
            onClick={() => open(listing?.parent ?? null)}
          >
            <Icon name="trackUp" />
            Up
          </button>
          <p className="file-picker-path" title={listing?.path ?? undefined}>
            {listing === null
              ? load.status === "error" && load.path !== null
                ? load.path
                : "Import folders"
              : (listing.path ?? "Import folders")}
          </p>
        </nav>

        <p id={statusId} role="status" aria-live="polite" className="file-picker-status">
          {load.status === "loading"
            ? "Loading folder…"
            : load.status === "error"
              ? load.message
              : listing === null
                ? ""
                : listing.path === null && listing.entries.length === 0
                  ? "No import folders are available. Set OPENCUT_MEDIA_ROOTS to the folders with your media."
                  : `${String(folders.length)} folder${folders.length === 1 ? "" : "s"}, ${String(media.length)} media file${media.length === 1 ? "" : "s"}${otherFiles > 0 ? ` (${String(otherFiles)} other file${otherFiles === 1 ? "" : "s"} not shown)` : ""}${listing.truncated ? ". The folder has more entries than can be shown." : "."}`}
        </p>

        {load.status === "error" ? (
          <div className="actions">
            <button type="button" onClick={() => open(load.path)}>
              Try again
            </button>
            <button type="button" onClick={() => open(null)}>
              Go to import folders
            </button>
          </div>
        ) : null}

        {listing === null ? null : (
          <ul
            className="file-list"
            aria-label={listing.path === null ? "Import folders" : `Contents of ${listing.path}`}
          >
            {folders.map((entry) => (
              <li key={entry.path}>
                <button
                  type="button"
                  className="file-row file-row-folder"
                  aria-label={`Open folder ${entry.name}`}
                  onClick={() => open(entry.path)}
                >
                  <Icon name="folder" />
                  <span className="file-name">{entry.name}</span>
                </button>
              </li>
            ))}
            {media.map((entry) => {
              const checked = chosen.has(entry.path);
              return (
                <li key={entry.path}>
                  <label className="file-row" data-checked={checked}>
                    <input type="checkbox" checked={checked} onChange={() => toggle(entry)} />
                    <Icon
                      name={
                        entry.media === "audio"
                          ? "audio"
                          : entry.media === "image"
                            ? "image"
                            : entry.media === "slides"
                              ? "slides"
                              : "film"
                      }
                    />
                    <span className="file-name">{entry.name}</span>
                    <span className="file-size">
                      {entry.sizeBytes === null ? "" : formatSize(entry.sizeBytes)}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        )}

        <footer className="modal-footer">
          <p className="hint">
            {count === 0
              ? "Tick the files to import. OpenCut reads them and never changes them."
              : `${String(count)} file${count === 1 ? "" : "s"} chosen.`}
          </p>
          <div className="actions">
            <button type="button" onClick={onClose}>
              Cancel
            </button>
            <button
              type="button"
              className="button-primary"
              disabled={count === 0}
              onClick={() => onImport([...chosen.keys()])}
            >
              Import {count === 0 ? "files" : `${String(count)} file${count === 1 ? "" : "s"}`}
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}
