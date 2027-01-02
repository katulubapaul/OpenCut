import { ChapterShorts } from "./ChapterShorts.js";
import type { AspectRatio, ExportPresetId } from "@opencut/contracts";
import {
  defaultRenderFileName,
  type RenderJobV1,
  type TimelineVariantV1,
} from "@opencut/contracts";
import type { CodePointRanges } from "@opencut/fonts";
import { useEffect, useId, useMemo, useRef, useState } from "react";

import {
  characterList,
  fontFilesUsed,
  glyphWarnings,
  type GlyphWarning,
} from "../export/glyph-warnings.js";
import { activeVariant } from "../store/editor-store.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { Icon } from "./icons.js";
import { variantLabel } from "./LayoutPanel.js";
import { renderStatusView } from "./operation-status.js";
import { formatTimecode } from "./timecode.js";

/*
 * Export (Requirements 8.1, 8.3, 8.5–8.8, 10.4).
 *
 * Before anything renders, the panel shows what the chosen preset produces (aspect
 * ratio, size, frame rate, format) and the exact file it will write. An export renders
 * the project as it is when it starts; editing continues meanwhile. Each export shows
 * its status and progress, can be cancelled, and when finished can be played or saved.
 * Failures say what went wrong and what to do, and can be retried.
 *
 * "Save this frame" saves the frame at the playhead as a PNG picture of the preset's size,
 * drawn by the same renderer as the export, so it is exactly that frame of the video.
 */

const ACTIVE: readonly RenderJobV1["status"][] = ["queued", "preparing", "rendering", "verifying"];

function sizeText(bytes: number): string {
  return bytes >= 1_000_000
    ? `${(bytes / 1_000_000).toFixed(1)} MB`
    : `${String(Math.max(1, Math.round(bytes / 1_000)))} kB`;
}

function etaText(at: string | null, now: number): string {
  if (at === null) return "";
  const seconds = Math.max(0, Math.round((Date.parse(at) - now) / 1_000));
  return seconds < 60
    ? `About ${String(seconds)} s left.`
    : `About ${String(Math.round(seconds / 60))} min left.`;
}

/** What a still's status says, where it differs from a video's. */
const STILL_DESCRIPTIONS: Partial<Record<RenderJobV1["status"], string>> = {
  rendering: "Drawing the frame. You can keep editing.",
  verifying: "Making sure the picture matches the preset.",
  completed: "The picture is ready.",
  failed: "The picture could not be saved. Your project is unchanged.",
  cancelled: "Saving the picture was stopped. Your project is unchanged.",
};

function RenderItem({
  job,
  folder,
  focus,
}: {
  job: RenderJobV1;
  folder: string | null;
  focus: boolean;
}) {
  const { store } = useEditor();
  const [playUrl, setPlayUrl] = useState<string | null>(null);
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null);
  const stillAtUs = job.stillAtUs ?? null;
  const still = stillAtUs !== null;
  const view = renderStatusView(job.status);
  const status = still
    ? { ...view, description: STILL_DESCRIPTIONS[job.status] ?? view.description }
    : view;
  const statusId = useId();
  const active = ACTIVE.includes(job.status);
  const variant = useEditorState((state) => state.project.snapshot?.variants[job.variantId]);
  const statusRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (focus) statusRef.current?.focus();
  }, [focus]);

  useEffect(() => {
    if (job.status !== "completed") return;
    let live = true;
    void store.renderFileUrl(job.id, true).then((url) => {
      if (live) setDownloadUrl(url);
    });
    return () => {
      live = false;
    };
  }, [store, job.id, job.status]);

  return (
    <li
      className="render-job"
      data-status={job.status}
      data-testid={`render-${job.id}`}
      aria-describedby={statusId}
    >
      <strong>{job.fileName}</strong> ({still ? `frame at ${formatTimecode(stillAtUs)}, ` : ""}
      {job.range === undefined
        ? ""
        : `${formatTimecode(job.range.startUs)} to ${formatTimecode(job.range.endUs)}, `}
      {job.burnCaptions === false ? "no captions, " : ""}
      {PRESET_NAMES[job.preset]}
      {variant === undefined ? "" : `, ${variantLabel(variant)}`}, revision {job.projectRevision})
      <p
        ref={statusRef}
        tabIndex={-1}
        role="status"
        aria-live="polite"
        id={statusId}
        data-testid="render-status"
      >
        {[
          `${status.label}. ${status.description}`,
          active && job.status !== "queued" ? `${String(Math.floor(job.progress.percent))}%.` : "",
          !still && job.status === "rendering" && job.progress.processedDurationUs !== null
            ? `${formatTimecode(job.progress.processedDurationUs)} of ${formatTimecode(job.durationUs)} rendered.`
            : "",
          !still && job.status === "rendering"
            ? etaText(job.progress.estimatedCompletionAt, Date.now())
            : "",
        ]
          .filter((part) => part !== "")
          .join(" ")}
      </p>
      {active ? (
        <>
          <progress
            max={100}
            value={job.status === "queued" ? 0 : job.progress.percent}
            aria-label={`Progress of ${job.fileName}`}
          />{" "}
          <button
            type="button"
            aria-label={`Cancel export of ${job.fileName}`}
            onClick={() => void store.cancelRender(job.id)}
          >
            Cancel
          </button>
        </>
      ) : null}
      {job.status === "completed" ? (
        <div>
          <p data-testid="render-saved">
            Saved to {folder === null ? job.fileName : `${folder}/${job.fileName}`}
            {job.outputSizeBytes === null ? "" : ` (${sizeText(job.outputSizeBytes)})`}.
          </p>
          {downloadUrl === null ? null : (
            <a href={downloadUrl} download={job.fileName}>
              Download {job.fileName}
            </a>
          )}{" "}
          <button
            type="button"
            onClick={() => {
              void store.renderFileUrl(job.id, false).then(setPlayUrl);
            }}
          >
            {still ? "Show here" : "Play here"}
          </button>
          {playUrl === null ? null : still ? (
            <img className="render-player" src={playUrl} alt={`Saved frame ${job.fileName}`} />
          ) : (
            <video
              className="render-player"
              src={playUrl}
              controls
              aria-label={`Exported video ${job.fileName}`}
            />
          )}
        </div>
      ) : null}
      {job.status === "failed" ? (
        <div>
          <p role="alert">{job.errorMessage ?? "The export failed. Your project is unchanged."}</p>
          <button
            type="button"
            onClick={() =>
              void store.startRender({
                variantId: job.variantId,
                preset: job.preset,
                fileName: null,
                stillAtUs,
                ...(job.range === undefined ? {} : { range: job.range }),
                ...(job.burnCaptions === false ? { burnCaptions: false } : {}),
              })
            }
          >
            {still ? "Save the frame again" : "Export again"}
          </button>
        </div>
      ) : null}
    </li>
  );
}

/** Warnings about characters the version's fonts cannot draw (Requirement 9.5). */
function useGlyphWarnings(variant: TimelineVariantV1 | undefined): GlyphWarning[] {
  const { store } = useEditor();
  const [coverage, setCoverage] = useState<ReadonlyMap<string, CodePointRanges>>(new Map());
  const files = variant === undefined ? [] : fontFilesUsed(variant);
  const key = files.join("\n");
  useEffect(() => {
    let live = true;
    const wanted = key === "" ? [] : key.split("\n");
    void Promise.all(
      wanted.map(async (file) => [file, await store.fontCoverage(file)] as const),
    ).then((loaded) => {
      if (!live) return;
      setCoverage(
        new Map(
          loaded.flatMap(([file, ranges]) =>
            ranges === null ? [] : [[file, ranges] as [string, CodePointRanges]],
          ),
        ),
      );
    });
    return () => {
      live = false;
    };
  }, [store, key]);
  return useMemo(
    () => (variant === undefined ? [] : glyphWarnings(variant, coverage)),
    [variant, coverage],
  );
}

function GlyphWarnings({ warnings }: { warnings: readonly GlyphWarning[] }) {
  const headingId = useId();
  if (warnings.length === 0) return null;
  return (
    <div
      className="export-warning"
      role="status"
      aria-labelledby={headingId}
      data-testid="glyph-warnings"
    >
      <p id={headingId}>
        <strong>Some text uses characters its font cannot draw.</strong> They will show in a
        different font. Change the font or the text, or export anyway.
      </p>
      <ul>
        {warnings.map((warning) => (
          <li key={warning.clipId}>
            “{warning.text.length > 40 ? `${warning.text.slice(0, 40)}…` : warning.text}” at{" "}
            {formatTimecode(warning.startUs)}: {warning.fontName} has no{" "}
            {characterList(warning.characters)}.
          </li>
        ))}
      </ul>
    </div>
  );
}

const PRESET_NAMES: Readonly<Record<ExportPresetId, string>> = {
  youtube: "YouTube",
  youtube_4k: "YouTube 4K",
  tiktok: "TikTok",
  instagram_square: "Instagram square",
  instagram_portrait: "Instagram portrait",
};

const SHAPE_NAMES: Readonly<Record<AspectRatio, string>> = {
  "16:9": "16:9 horizontal",
  "9:16": "9:16 vertical",
  "1:1": "1:1 square",
  "4:5": "4:5 portrait",
};

export function ExportPanel() {
  const { store } = useEditor();
  const snapshot = useEditorState((state) => state.project.snapshot);
  const options = useEditorState((state) => state.renders.options);
  const jobs = useEditorState((state) => state.renders.jobs);
  const pendingEdits = useEditorState((state) => state.pendingEdits);
  const playheadUs = useEditorState((state) => state.playheadUs);
  const [variantId, setVariantId] = useState("");
  const [presetId, setPresetId] = useState<ExportPresetId | "">("");
  const [fileName, setFileName] = useState("");
  const [focusJobId, setFocusJobId] = useState<string | null>(null);
  const ids = {
    variant: useId(),
    preset: useId(),
    file: useId(),
    still: useId(),
    burn: useId(),
  };
  const [burnCaptions, setBurnCaptions] = useState(true);
  const projectId = snapshot?.projectId ?? null;
  const shownVariant = snapshot?.variants[variantId] ?? activeVariant(snapshot);
  const warnings = useGlyphWarnings(shownVariant);

  useEffect(() => {
    if (projectId !== null) void store.loadExportOptions();
  }, [store, projectId]);

  if (snapshot === null) return null;
  const variants = Object.values(snapshot.variants);
  const variant = snapshot.variants[variantId] ?? activeVariant(snapshot);
  if (variant === undefined) return null;
  const presets = options.value?.presets ?? [];
  const preset =
    presets.find((item) => item.id === presetId) ??
    presets.find((item) => item.aspectRatio === variant.aspectRatio) ??
    presets[0];
  const mismatch = preset !== undefined && preset.aspectRatio !== variant.aspectRatio;
  const defaultName =
    preset === undefined ? "" : defaultRenderFileName(snapshot.name, preset.id, snapshot.revision);
  const chosenName =
    fileName.trim() === ""
      ? defaultName
      : fileName.trim().toLowerCase().endsWith(".mp4")
        ? fileName.trim()
        : `${fileName.trim()}.mp4`;
  const folder = options.value?.destinationFolder ?? null;
  const hasCaptions = variant.tracks.some(
    (track) =>
      track.kind === "caption" &&
      track.clips.some((clip) => clip.generatedContent?.type === "caption"),
  );

  return (
    <section aria-labelledby="export-heading" className="export-panel">
      <h3 id="export-heading">Export</h3>
      {options.status === "error" ? <p role="alert">Export settings could not be loaded.</p> : null}
      {preset === undefined ? (
        <p role="status">Loading export presets…</p>
      ) : (
        <form
          className="panel-card"
          aria-label="Export a video"
          onSubmit={(event) => {
            event.preventDefault();
            if (mismatch) return;
            void store
              .startRender({
                variantId: variant.id,
                preset: preset.id,
                fileName: fileName.trim() === "" ? null : fileName.trim(),
                ...(hasCaptions && !burnCaptions ? { burnCaptions: false } : {}),
              })
              .then((job) => {
                if (job === null) return;
                setFileName("");
                setFocusJobId(job.id);
              });
          }}
        >
          <div className="field-row">
            <div className="field">
              <label htmlFor={ids.variant}>Version</label>
              <select
                id={ids.variant}
                value={variant.id}
                onChange={(event) => setVariantId(event.target.value)}
              >
                {variants.map((item) => (
                  <option key={item.id} value={item.id}>
                    {variantLabel(item)} ({item.aspectRatio})
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor={ids.preset}>Preset</label>
              <select
                id={ids.preset}
                value={preset.id}
                onChange={(event) => setPresetId(event.target.value as ExportPresetId)}
              >
                {presets.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </div>
          </div>
          <dl className="export-details" data-testid="export-details">
            <dt>Aspect ratio</dt>
            <dd>{SHAPE_NAMES[preset.aspectRatio]}</dd>
            <dt>Resolution</dt>
            <dd>
              {preset.width} x {preset.height}
            </dd>
            <dt>Frame rate</dt>
            <dd>{preset.fps} fps</dd>
            <dt>Format</dt>
            <dd>
              {preset.format} ({preset.videoCodec} video, {preset.audioCodec} audio)
            </dd>
            <dt>Length</dt>
            <dd>{formatTimecode(variant.durationUs)}</dd>
            <dt>Destination</dt>
            <dd data-testid="export-destination">
              {folder === null ? chosenName : `${folder}/${chosenName}`}
            </dd>
          </dl>
          <div className="field">
            <label htmlFor={ids.file}>File name</label>
            <input
              id={ids.file}
              value={fileName}
              placeholder={defaultName}
              maxLength={120}
              onChange={(event) => setFileName(event.target.value)}
            />
          </div>
          {mismatch ? (
            <p role="alert">
              The {preset.name} preset makes {preset.aspectRatio} videos, but{" "}
              {variantLabel(variant)} is {variant.aspectRatio}. Choose the other preset, or make a{" "}
              {preset.aspectRatio} version in Versions and layout.
            </p>
          ) : null}
          {hasCaptions ? (
            <div className="field field-inline">
              <input
                id={ids.burn}
                type="checkbox"
                checked={burnCaptions}
                aria-describedby={`${ids.burn}-hint`}
                onChange={(event) => setBurnCaptions(event.target.checked)}
              />
              <label htmlFor={ids.burn}>Burn captions into the video</label>
              <p className="hint" id={`${ids.burn}-hint`}>
                {burnCaptions
                  ? "Captions are part of the picture, everywhere the video is shown."
                  : "Captions are left out of the picture. Upload them separately: download an .srt or .vtt file in the Captions tab. Viewers can then turn them on and off."}
              </p>
            </div>
          ) : null}
          <GlyphWarnings warnings={warnings} />
          <div className="actions">
            <button
              type="submit"
              className="button-large"
              disabled={mismatch || pendingEdits > 0 || variant.durationUs === 0}
            >
              <Icon name="import" />
              Export {preset.name} video
            </button>
          </div>
          {variant.durationUs === 0 ? (
            <p className="hint">The timeline is empty, so there is nothing to export.</p>
          ) : null}
          <p className="hint">
            The export uses the project as it is when you start it. You can keep editing while it
            renders.
          </p>
        </form>
      )}
      {preset === undefined ? null : (
        <section className="panel-card" aria-labelledby={`${ids.still}-heading`}>
          <h4 id={`${ids.still}-heading`}>Save this frame</h4>
          <p className="hint" id={ids.still}>
            Saves the frame at the playhead,{" "}
            {formatTimecode(Math.min(playheadUs, variant.durationUs))}, of {variantLabel(variant)}{" "}
            as a {preset.width} x {preset.height} PNG picture, exactly as it looks in the{" "}
            {preset.name} export. Use it for a thumbnail or a slide.
          </p>
          <button
            type="button"
            aria-describedby={ids.still}
            disabled={mismatch || pendingEdits > 0 || variant.durationUs === 0}
            onClick={() => {
              void store
                .startRender({
                  variantId: variant.id,
                  preset: preset.id,
                  fileName: null,
                  stillAtUs: Math.min(playheadUs, variant.durationUs),
                })
                .then((job) => {
                  if (job !== null) setFocusJobId(job.id);
                });
            }}
          >
            Save frame as PNG
          </button>
        </section>
      )}
      {preset === undefined ? null : (
        <ChapterShorts
          variant={variant}
          preset={preset}
          disabled={mismatch || pendingEdits > 0 || variant.durationUs === 0}
          burnCaptions={!hasCaptions || burnCaptions}
        />
      )}
      {jobs.length === 0 ? null : (
        <ul aria-label="Exports" className="render-jobs">
          {[...jobs].reverse().map((job) => (
            <RenderItem key={job.id} job={job} folder={folder} focus={job.id === focusJobId} />
          ))}
        </ul>
      )}
    </section>
  );
}
