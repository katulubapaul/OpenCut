import type { MediaJobV1, SourceAssetV1 } from "@opencut/contracts";
import { useId, useState, type FormEvent } from "react";

import { buildAddAsset } from "../timeline/timeline-edits.js";
import { useEditor, useEditorState } from "./editor-context.js";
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
            <span role="status" aria-live="polite">
              {name.charAt(0).toUpperCase() + name.slice(1)}: {view.label}
              {job.status === "running"
                ? ` ${String(Math.floor(job.progress.percent))}%`
                : ""}.{" "}
              {job.status === "failed" ? (job.errorMessage ?? view.description) : view.description}
            </span>{" "}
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
  const check = buildAddAsset(snapshot, asset.id, playheadUs, "clip-check");

  async function add(): Promise<void> {
    const current = store.getState();
    if (current.project.snapshot === null) return;
    const clipId = store.newId();
    const result = buildAddAsset(current.project.snapshot, asset.id, current.playheadUs, clipId);
    if (!result.ok || result.command.type !== "add_clip") return;
    const { trackId } = result.command;
    if (await store.dispatchCommand(result.command)) store.setSelection([{ trackId, clipId }]);
  }

  return (
    <li className="media-asset" data-asset-id={asset.id} data-availability={asset.availability}>
      <span className="media-asset-name">{name}</span>{" "}
      <span className="media-asset-meta">
        {asset.kind}
        {asset.probe.durationUs > 0 ? `, ${formatTimecode(asset.probe.durationUs)}` : ""}
        {asset.availability === "available" ? "" : `, ${AVAILABILITY_TEXT[asset.availability]}`}
      </span>{" "}
      <button
        type="button"
        disabled={!check.ok}
        aria-describedby={check.ok ? undefined : reasonId}
        onClick={() => void add()}
      >
        Add {name} to timeline
      </button>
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
  const uris = paths
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  async function onImport(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (uris.length === 0 || media.importing) return;
    const result = await store.importAssets(uris);
    if (result !== null && result.rejected.length === 0) setPaths("");
  }

  const lastImport = media.lastImport;
  return (
    <section aria-labelledby="media-bin-heading" className="media-bin">
      <h3 id="media-bin-heading">Media bin</h3>
      <form aria-label="Import media" onSubmit={(event) => void onImport(event)}>
        <label htmlFor={pathsId}>Files to import</label>
        <textarea
          id={pathsId}
          rows={2}
          value={paths}
          aria-describedby={hintId}
          disabled={media.importing}
          onChange={(event) => setPaths(event.target.value)}
        />
        <p id={hintId} className="hint">
          One absolute file path per line. OpenCut reads the files and never changes them.
        </p>
        <button type="submit" disabled={uris.length === 0 || media.importing}>
          {media.importing ? "Importing…" : "Import"}
        </button>
      </form>

      <p role="status" aria-live="polite" data-testid="import-status">
        {lastImport === null
          ? ""
          : `Imported ${String(lastImport.accepted.length)}, rejected ${String(lastImport.rejected.length)}.`}
      </p>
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
        <p>No media yet. Import files to add them to the project.</p>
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
