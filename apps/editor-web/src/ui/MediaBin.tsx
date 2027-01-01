import type { MediaJobV1, SourceAssetV1 } from "@opencut/contracts";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { buildAddAssetCommands } from "../timeline/timeline-edits.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { FilePicker } from "./FilePicker.js";
import { Icon } from "./icons.js";
import { mediaJobStatusView, mediaOperationText } from "./operation-status.js";
import { formatTimecode } from "./timecode.js";

/** The file name of a Source Asset, from its file: URI. */
export function assetDisplayName(asset: Pick<SourceAssetV1, "sourceUri" | "id">): string {
  const last = asset.sourceUri
    .split(/[\\/]/)
    .filter((part) => part.length > 0)
    .at(-1);
  if (last === undefined) return asset.id;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

const AVAILABILITY_TEXT: Readonly<Record<SourceAssetV1["availability"], string>> = {
  available: "Available",
  missing: "Missing: the source file cannot be found",
  unsupported: "Unsupported",
};

/**
 * Turns the import field into file paths: one per line, trimmed, blank lines skipped.
 * Windows "Copy as path" wraps a path in double quotes, so one pair of matching quotes
 * around a line is removed.
 */
export function parseImportPaths(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .map((line) => (/^(["'])(.*)\1$/.exec(line)?.[2] ?? line).trim())
    .filter((line) => line.length > 0);
}

/** Separates PDFs (imported as slides) from other files (imported as they are). */
export function splitSlidePaths(paths: readonly string[]): {
  slides: string[];
  media: string[];
} {
  const isPdf = (path: string) => /\.pdf$/i.test(path);
  return { slides: paths.filter(isPdf), media: paths.filter((path) => !isPdf(path)) };
}

/** Seconds each slide stays on screen, from the field; 5 s when the field is not a number. */
export function slideSeconds(text: string): number {
  const value = Number(text);
  return Number.isFinite(value) && value > 0 ? Math.min(Math.max(value, 0.5), 600) : 5;
}

/** "1920×1080 · 30 fps" for video, "48 kHz · stereo" for audio. */
function technicalSummary(asset: SourceAssetV1): string {
  const video = asset.probe.streams.find((stream) => stream.kind === "video");
  if (video !== undefined && video.width !== null && video.height !== null) {
    const rate =
      video.frameRate === null
        ? ""
        : ` · ${String(Math.round(video.frameRate * 100) / 100)}\u00a0fps`;
    return `${String(video.width)}×${String(video.height)}${rate}`;
  }
  const audio = asset.probe.streams.find((stream) => stream.kind === "audio");
  if (audio !== undefined && audio.sampleRate !== null) {
    const channels = audio.channels === 1 ? " · mono" : audio.channels === 2 ? " · stereo" : "";
    return `${String(Math.round(audio.sampleRate / 100) / 10)} kHz${channels}`;
  }
  return asset.probe.format;
}

/** The generated thumbnail when there is one, otherwise an icon for the kind of media. */
function AssetThumbnail({ asset }: { asset: SourceAssetV1 }) {
  const { store } = useEditor();
  // Refetch whenever a newer thumbnail job finishes.
  const ready = useEditorState((state) =>
    state.mediaJobs
      .filter(
        (job) =>
          job.assetId === asset.id && job.operation === "thumbnail" && job.status === "completed",
      )
      .map((job) => job.updatedAt)
      .sort()
      .at(-1),
  );
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (ready === undefined) return;
    let current = true;
    void store.thumbnailUrl(asset.id).then((link) => {
      if (!current) return;
      setFailed(false);
      setUrl(link);
    });
    return () => {
      current = false;
    };
  }, [store, asset.id, ready]);

  const duration = asset.probe.durationUs > 0 ? formatTimecode(asset.probe.durationUs) : null;
  return (
    <div className="media-thumb" data-kind={asset.kind} aria-hidden="true">
      {url !== null && !failed ? (
        <img src={url} alt="" onError={() => setFailed(true)} />
      ) : (
        <Icon name={asset.kind === "audio" ? "audio" : "film"} />
      )}
      {duration === null ? null : <span className="media-thumb-duration">{duration}</span>}
    </div>
  );
}

/** The latest job of each derived-media kind for an asset, with its state. */
function DerivedMedia({ assetId }: { assetId: string }) {
  const { store } = useEditor();
  const jobs = useEditorState((state) => state.mediaJobs);
  const latest = new Map<string, MediaJobV1>();
  for (const job of jobs) {
    if (job.assetId !== assetId || job.operation === "probe") continue;
    const seen = latest.get(job.operation);
    if (seen === undefined || seen.createdAt <= job.createdAt) latest.set(job.operation, job);
  }
  if (latest.size === 0) return null;
  return (
    <ul className="media-jobs" aria-label="Preview files">
      {[...latest.values()].map((job) => {
        const view = mediaJobStatusView(job.status);
        const name = mediaOperationText(job.operation);
        return (
          <li key={job.id} data-status={job.status} data-testid={`media-job-${job.id}`}>
            <span role="status" aria-live="polite" className="media-job-status">
              <span className="media-job-label">
                {name.charAt(0).toUpperCase() + name.slice(1)}: {view.label}
                {job.status === "running" ? ` ${String(Math.floor(job.progress.percent))}%` : ""}.
              </span>{" "}
              {/* The explanation is shown only when something needs the Creator's attention. */}
              <span
                className={
                  job.status === "failed" || job.status === "cancelled"
                    ? "media-job-detail"
                    : "visually-hidden"
                }
              >
                {job.status === "failed"
                  ? (job.errorMessage ?? view.description)
                  : view.description}
              </span>
            </span>
            {job.status === "running" ? (
              <span className="media-job-progress" aria-hidden="true">
                <span style={{ width: `${String(Math.floor(job.progress.percent))}%` }} />
              </span>
            ) : null}{" "}
            {job.status === "failed" || job.status === "cancelled" ? (
              <button type="button" onClick={() => void store.mediaJobAction(job.id, "retry")}>
                Retry {name}
              </button>
            ) : job.status === "queued" || job.status === "running" ? (
              <button type="button" onClick={() => void store.mediaJobAction(job.id, "cancel")}>
                Cancel {name}
              </button>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function AssetItem({ asset }: { asset: SourceAssetV1 }) {
  const { store } = useEditor();
  const snapshot = useEditorState((state) => state.project.snapshot);
  const playheadUs = useEditorState((state) => state.playheadUs);
  const reasonId = useId();
  if (snapshot === null) return null;
  const name = assetDisplayName(asset);
  // The ID is only a placeholder for the check; adding generates a fresh one.
  const check = buildAddAssetCommands(snapshot, asset.id, playheadUs, {
    clipId: "clip-check",
    trackId: "track-check",
  });

  async function add(): Promise<void> {
    const current = store.getState();
    if (current.project.snapshot === null) return;
    const clipId = store.newId();
    const result = buildAddAssetCommands(current.project.snapshot, asset.id, current.playheadUs, {
      clipId,
      trackId: store.newId(),
    });
    if (!result.ok) return;
    for (const command of result.commands) {
      if (!(await store.dispatchCommand(command))) return;
    }
    store.setSelection([{ trackId: result.trackId, clipId }]);
  }

  return (
    <li className="media-asset" data-asset-id={asset.id} data-availability={asset.availability}>
      <div className="media-asset-row">
        <AssetThumbnail asset={asset} />
        <div className="media-asset-text">
          <span className="media-asset-name" title={name}>
            {name}
          </span>{" "}
          <span className="media-asset-meta">
            <span className="visually-hidden">
              {asset.kind}
              {asset.probe.durationUs > 0 ? `, ${formatTimecode(asset.probe.durationUs)}` : ""}
            </span>
            <span aria-hidden="true">{technicalSummary(asset)}</span>
            {asset.availability === "available" ? (
              ""
            ) : (
              <span className="media-asset-problem">{AVAILABILITY_TEXT[asset.availability]}</span>
            )}
          </span>
        </div>
        <button
          type="button"
          className="media-add"
          disabled={!check.ok}
          aria-describedby={check.ok ? undefined : reasonId}
          title={`Add ${name} to the timeline at the playhead`}
          onClick={() => void add()}
        >
          <Icon name="plus" />
          Add<span className="visually-hidden"> {name} to timeline</span>
        </button>
      </div>
      {check.ok ? null : (
        <span id={reasonId} className="hint">
          {check.reason}
        </span>
      )}
      <DerivedMedia assetId={asset.id} />
    </li>
  );
}

export function MediaBin() {
  const { store } = useEditor();
  const assets = useEditorState((state) => state.project.snapshot?.assets);
  const media = useEditorState((state) => state.media);
  const [paths, setPaths] = useState("");
  const pathsId = useId();
  const hintId = useId();
  const items = Object.values(assets ?? {});
  const uris = parseImportPaths(paths);

  const [picking, setPicking] = useState(false);
  const browseRef = useRef<HTMLButtonElement>(null);
  const [seconds, setSeconds] = useState("5");
  const secondsId = useId();
  const slidesHintId = useId();
  const [slidesError, setSlidesError] = useState<string | null>(null);

  /** Imports PDFs as slides placed at the playhead, and everything else as it is. */
  async function importPaths(chosen: readonly string[]): Promise<boolean> {
    const { slides, media: files } = splitSlidePaths(chosen);
    setSlidesError(null);
    let ok = true;
    if (files.length > 0) {
      const result = await store.importAssets(files);
      ok = result !== null && result.rejected.length === 0;
    }
    for (const pdf of slides) {
      const result = await store.importSlides(pdf, Math.round(slideSeconds(seconds) * 1_000_000));
      if (!result.ok) {
        ok = false;
        const name = pdf.split(/[\\/]/).at(-1) ?? pdf;
        setSlidesError(
          `The slides from ${name} were not imported. ${result.error?.message ?? "Try again."}`,
        );
      }
    }
    return ok;
  }

  function closePicker(): void {
    setPicking(false);
    // Back to the button that opened the dialog.
    requestAnimationFrame(() => browseRef.current?.focus());
  }

  async function onImport(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (uris.length === 0 || media.importing) return;
    if (await importPaths(uris)) setPaths("");
  }

  const lastImport = media.lastImport;
  return (
    <section aria-labelledby="media-bin-heading" className="media-bin">
      <h3 id="media-bin-heading">Media bin</h3>
      <div className="media-browse">
        <button
          ref={browseRef}
          type="button"
          className="button-primary media-browse-button"
          disabled={media.importing}
          aria-haspopup="dialog"
          onClick={() => setPicking(true)}
        >
          <Icon name="browse" />
          Browse for media…
        </button>
      </div>
      {picking ? (
        <FilePicker
          onClose={closePicker}
          onImport={(chosen) => {
            closePicker();
            void importPaths(chosen);
          }}
        />
      ) : null}
      <p className="media-or" aria-hidden="true">
        or paste file paths
      </p>
      <form aria-label="Import media" onSubmit={(event) => void onImport(event)}>
        <label htmlFor={pathsId}>Files to import</label>
        <textarea
          id={pathsId}
          rows={2}
          spellCheck={false}
          placeholder={"C:\\Users\\you\\Videos\\lesson.mp4"}
          value={paths}
          aria-describedby={hintId}
          disabled={media.importing}
          onChange={(event) => setPaths(event.target.value)}
        />
        <p id={hintId} className="hint">
          Paste full file paths, one per line. OpenCut reads the files and never changes them.
        </p>
        <div className="media-slides">
          <label htmlFor={secondsId}>Seconds per slide</label>
          <input
            id={secondsId}
            type="number"
            min={0.5}
            max={600}
            step={0.5}
            value={seconds}
            aria-describedby={slidesHintId}
            onChange={(event) => setSeconds(event.target.value)}
          />
        </div>
        <p id={slidesHintId} className="hint">
          A PDF becomes slides: export the presentation as PDF from PowerPoint, Keynote or Google
          Slides. Its pages are placed one after another at the playhead.
        </p>
        <button type="submit" disabled={uris.length === 0 || media.importing}>
          <Icon name="import" />
          {media.importing ? "Importing…" : "Import"}
        </button>
      </form>

      <p role="status" aria-live="polite" data-testid="import-status">
        {lastImport === null
          ? ""
          : `Imported ${String(lastImport.accepted.length)}, rejected ${String(lastImport.rejected.length)}.`}
      </p>
      {slidesError === null ? null : (
        <p role="alert" className="media-rejected">
          {slidesError}
        </p>
      )}
      {lastImport !== null && lastImport.rejected.length > 0 ? (
        <ul aria-label="Rejected files" className="media-rejected">
          {lastImport.rejected.map((item) => (
            <li key={`${String(item.index)}-${item.displayName}`}>
              {item.displayName}: {item.message}
            </li>
          ))}
        </ul>
      ) : null}

      {items.length === 0 ? (
        <div className="empty-state">
          <Icon name="film" />
          <p>No media yet. Import files to add them to the project.</p>
        </div>
      ) : (
        <ul aria-label="Source assets" className="media-assets">
          {items.map((asset) => (
            <AssetItem key={asset.id} asset={asset} />
          ))}
        </ul>
      )}
    </section>
  );
}
