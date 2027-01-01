import type { ClipV1, SourceAssetV1, TrackV1, TranscriptV1 } from "@opencut/contracts";
import {
  captionCuesOfTrack,
  formatCaptionFile,
  MAX_CAPTION_FILE_CHARS,
  type CaptionFileFormat,
} from "@opencut/timeline-core";
import { useId, useRef, useState, type FormEvent } from "react";

import { activeVariant } from "../store/editor-store.js";
import { orderedTracks } from "../timeline/timeline-geometry.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { assetDisplayName } from "./MediaBin.js";
import { trackLabels } from "./Timeline.js";
import { formatTimecode } from "./timecode.js";

/*
 * Caption inspector (Requirements 3.5, 10.4). Edits one selected Caption Clip: text,
 * timing, and style. Changes go through update_caption, so they are undoable, refresh
 * Preview, and never touch the Transcript. Style can also be applied to every Caption on
 * the Track in one edit.
 */

type CaptionClip = ClipV1 & {
  generatedContent: Extract<NonNullable<ClipV1["generatedContent"]>, { type: "caption" }>;
};
type CaptionStyle = CaptionClip["generatedContent"]["style"];

const FONTS: readonly { value: string; label: string }[] = [
  { value: "sans-serif", label: "Sans serif" },
  { value: "serif", label: "Serif" },
  { value: "monospace", label: "Monospace" },
];

function isCaption(clip: ClipV1 | undefined): clip is CaptionClip {
  return clip?.generatedContent?.type === "caption";
}

/** Parses seconds such as "1.25" or minutes:seconds such as "1:02.5" to microseconds. */
export function parseTimeInput(value: string): number | null {
  const match = /^\s*(?:(\d+):)?(\d+(?:\.\d{0,6})?)\s*$/.exec(value);
  if (match === null) return null;
  const minutes = Number(match[1] ?? "0");
  const seconds = Number(match[2]);
  const us = Math.round((minutes * 60 + seconds) * 1_000_000);
  return Number.isSafeInteger(us) ? us : null;
}

function secondsText(us: number): string {
  return (us / 1_000_000).toFixed(3);
}

function Form({ track, clip, label }: { track: TrackV1; clip: CaptionClip; label: string }) {
  const { store } = useEditor();
  const durationUs = useEditorState(
    (state) => activeVariant(state.project.snapshot)?.durationUs ?? 0,
  );
  const variantId = useEditorState((state) => state.project.snapshot?.activeVariantId ?? "");
  const content = clip.generatedContent;
  const [text, setText] = useState(content.text);
  const [start, setStart] = useState(secondsText(clip.timelineStartUs));
  const [end, setEnd] = useState(secondsText(clip.timelineStartUs + clip.timelineDurationUs));
  const [style, setStyle] = useState<CaptionStyle>(content.style);
  const ids = {
    text: useId(),
    start: useId(),
    end: useId(),
    size: useId(),
    color: useId(),
    background: useId(),
    noBackground: useId(),
    align: useId(),
    font: useId(),
    error: useId(),
  };

  const startUs = parseTimeInput(start);
  const endUs = parseTimeInput(end);
  const others = track.clips.filter((other) => other.id !== clip.id);
  let error: string | null = null;
  if (startUs === null || endUs === null)
    error = "Enter times in seconds, for example 12.5 or 1:02.5.";
  else if (endUs <= startUs) error = "The caption must end after it starts.";
  else if (endUs > durationUs)
    error = `The caption must end by ${formatTimecode(durationUs)}, the end of the timeline.`;
  else if (
    others.some(
      (other) =>
        startUs < other.timelineStartUs + other.timelineDurationUs && other.timelineStartUs < endUs,
    )
  ) {
    error = "The caption would overlap another caption on this track.";
  }
  const sizeValid =
    Number.isFinite(style.fontSizePx) && style.fontSizePx >= 8 && style.fontSizePx <= 200;
  if (error === null && !sizeValid) error = "Font size must be between 8 and 200 pixels.";

  function onSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (error !== null || startUs === null || endUs === null) return;
    void store.dispatchCommand({
      type: "update_caption",
      variantId,
      trackId: track.id,
      clipId: clip.id,
      text,
      range: { startUs, endUs },
      style,
    });
  }

  function applyStyleToTrack(): void {
    if (!sizeValid) return;
    void store.dispatchCommand({
      type: "set_caption_clips",
      variantId,
      trackId: track.id,
      clips: track.clips.map((item) =>
        isCaption(item) ? { ...item, generatedContent: { ...item.generatedContent, style } } : item,
      ),
    });
  }

  const set = <K extends keyof CaptionStyle>(key: K, value: CaptionStyle[K]) =>
    setStyle((current) => ({ ...current, [key]: value }));

  return (
    <form aria-label={`Edit caption on ${label}`} onSubmit={onSubmit} className="caption-inspector">
      <div className="field">
        <label htmlFor={ids.text}>Caption text</label>
        <textarea
          id={ids.text}
          rows={2}
          value={text}
          onChange={(event) => setText(event.target.value)}
        />
      </div>
      <div className="field-row">
        <div className="field">
          <label htmlFor={ids.start}>Start (seconds)</label>
          <input
            id={ids.start}
            inputMode="decimal"
            value={start}
            aria-invalid={startUs === null}
            aria-describedby={error === null ? undefined : ids.error}
            onChange={(event) => setStart(event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor={ids.end}>End (seconds)</label>
          <input
            id={ids.end}
            inputMode="decimal"
            value={end}
            aria-invalid={endUs === null || (startUs !== null && endUs <= startUs)}
            aria-describedby={error === null ? undefined : ids.error}
            onChange={(event) => setEnd(event.target.value)}
          />
        </div>
      </div>
      <fieldset>
        <legend>Style</legend>
        <div className="field-row">
          <div className="field">
            <label htmlFor={ids.font}>Font</label>
            <select
              id={ids.font}
              value={style.fontFamily}
              onChange={(event) => set("fontFamily", event.target.value)}
            >
              {FONTS.some((font) => font.value === style.fontFamily) ? null : (
                <option value={style.fontFamily}>{style.fontFamily}</option>
              )}
              {FONTS.map((font) => (
                <option key={font.value} value={font.value}>
                  {font.label}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={ids.size}>Font size (pixels)</label>
            <input
              id={ids.size}
              type="number"
              min={8}
              max={200}
              value={style.fontSizePx}
              aria-invalid={!sizeValid}
              onChange={(event) => set("fontSizePx", Number(event.target.value))}
            />
          </div>
        </div>
        <div className="field-row">
          <div className="field field-inline">
            <input
              id={ids.color}
              type="color"
              value={style.color}
              onChange={(event) => set("color", event.target.value)}
            />
            <label htmlFor={ids.color}>Text color</label>
          </div>
          <div className="field field-inline">
            <input
              id={ids.background}
              type="color"
              value={style.backgroundColor ?? "#000000"}
              disabled={style.backgroundColor === null}
              onChange={(event) => set("backgroundColor", event.target.value)}
            />
            <label htmlFor={ids.background}>Background color</label>
          </div>
        </div>
        <div className="field-row">
          <div className="field field-inline">
            <input
              id={ids.noBackground}
              type="checkbox"
              checked={style.backgroundColor === null}
              onChange={(event) => set("backgroundColor", event.target.checked ? null : "#000000")}
            />
            <label htmlFor={ids.noBackground}>No background</label>
          </div>
          <div className="field">
            <label htmlFor={ids.align}>Alignment</label>
            <select
              id={ids.align}
              value={style.align}
              onChange={(event) => set("align", event.target.value as CaptionStyle["align"])}
            >
              <option value="left">Left</option>
              <option value="center">Center</option>
              <option value="right">Right</option>
            </select>
          </div>
        </div>
      </fieldset>
      {error === null ? null : (
        <p id={ids.error} role="alert">
          {error}
        </p>
      )}
      <div className="actions">
        <button type="submit" disabled={error !== null}>
          Apply caption changes
        </button>
        <button type="button" disabled={!sizeValid} onClick={applyStyleToTrack}>
          Apply style to all captions on {label}
        </button>
      </div>
      <p className="hint">Editing a caption never changes the transcript.</p>
    </form>
  );
}

function SelectedCaption() {
  const snapshot = useEditorState((state) => state.project.snapshot);
  const selection = useEditorState((state) => state.selection.clips);
  const variant = activeVariant(snapshot);
  const ref = selection.length === 1 ? selection[0] : undefined;
  const track = variant?.tracks.find((item) => item.id === ref?.trackId);
  const clip = track?.clips.find((item) => item.id === ref?.clipId);
  if (variant === undefined || track === undefined || !isCaption(clip)) {
    return (
      <p className="hint" data-testid="caption-selection-hint">
        Select a caption on the timeline to edit its text, timing, and style.
      </p>
    );
  }
  const label = trackLabels(orderedTracks(variant)).get(track.id) ?? track.id;
  // Remount when the clip or its stored values change, so the form shows them.
  return (
    <Form key={`${clip.id}:${JSON.stringify(clip)}`} track={track} clip={clip} label={label} />
  );
}

/** The Captions tab: make captions from a transcript, then edit the selected one. */
export function CaptionInspector() {
  const snapshot = useEditorState((state) => state.project.snapshot);
  const transcripts = Object.values(snapshot?.transcripts ?? {});
  const assets: Readonly<Record<string, SourceAssetV1>> = snapshot?.assets ?? {};
  return (
    <section aria-labelledby="caption-inspector-heading" className="caption-panel">
      <h3 id="caption-inspector-heading">Captions</h3>
      <div className="panel-card">
        <h4>Make captions from a transcript</h4>
        {transcripts.length === 0 ? (
          <p className="hint">
            Transcribe a video in the Transcript tab to make captions from what is said.
          </p>
        ) : (
          transcripts.map((transcript) => {
            const asset = assets[transcript.assetId];
            return (
              <div key={transcript.id} className="caption-source">
                {transcripts.length > 1 && asset !== undefined ? (
                  <h5>{assetDisplayName(asset)}</h5>
                ) : null}
                <CaptionGenerator transcript={transcript} />
              </div>
            );
          })
        )}
      </div>
      <CaptionFiles />
      <div className="panel-card">
        <h4>Selected caption</h4>
        <SelectedCaption />
      </div>
    </section>
  );
}

function CaptionGenerator({ transcript }: { transcript: TranscriptV1 }) {
  const { store } = useEditor();
  const snapshot = useEditorState((state) => state.project.snapshot);
  const variant = activeVariant(snapshot);
  const tracks = variant === undefined ? [] : orderedTracks(variant);
  const labels = trackLabels(tracks);
  const captionTracks = tracks.filter((track) => track.kind === "caption");
  const [choice, setChoice] = useState<string>("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const fieldId = useId();
  const target = choice === "" ? (captionTracks[0]?.id ?? "new") : choice;
  const existing = captionTracks.find((track) => track.id === target)?.clips.length ?? 0;
  const targetLabel = target === "new" ? "a new caption track" : (labels.get(target) ?? target);

  function generate(): void {
    setBusy(true);
    setConfirming(false);
    void store.generateCaptions(transcript.id, target).then(() => setBusy(false));
  }

  return (
    <div role="group" aria-label="Generate captions" className="caption-generator">
      <div className="field">
        <label htmlFor={fieldId}>Captions track</label>
        <select
          id={fieldId}
          value={target}
          onChange={(event) => {
            setChoice(event.target.value);
            setConfirming(false);
          }}
        >
          {captionTracks.map((track) => (
            <option key={track.id} value={track.id}>
              {labels.get(track.id)} ({track.clips.length} captions)
            </option>
          ))}
          <option value="new">New caption track</option>
        </select>
      </div>
      {confirming ? (
        <span role="alert">
          {`Replace the ${String(existing)} caption${existing === 1 ? "" : "s"} on ${targetLabel}? You can undo this.`}{" "}
          <button type="button" onClick={generate}>
            Replace captions
          </button>{" "}
          <button type="button" onClick={() => setConfirming(false)}>
            Keep current captions
          </button>
        </span>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() => (existing > 0 ? setConfirming(true) : generate())}
        >
          Generate captions
        </button>
      )}
    </div>
  );
}

/** A file name from the project and track names, safe on every system. */
function captionFileName(projectName: string, trackLabel: string, format: CaptionFileFormat) {
  const slug = (text: string) =>
    text
      .normalize("NFKD")
      .replace(/[^\p{L}\p{N}]+/gu, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase()
      .slice(0, 60);
  return `${slug(projectName) || "captions"}-${slug(trackLabel) || "captions"}.${format}`;
}

/** The text of a chosen file. */
function readText(file: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === "string" ? reader.result : "");
    reader.onerror = () => reject(reader.error ?? new Error("The file could not be read."));
    reader.readAsText(file);
  });
}

/** Saves a text file through the browser's download, as the export's Download link does. */
function download(name: string, contents: string, type: string): void {
  const url = URL.createObjectURL(new Blob([contents], { type }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.rel = "noopener";
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * Caption files: download a caption Track as SRT or WebVTT, for YouTube, Vimeo or a
 * course platform, and import an SRT or WebVTT file onto a caption Track.
 */
function CaptionFiles() {
  const { store } = useEditor();
  const snapshot = useEditorState((state) => state.project.snapshot);
  const variant = activeVariant(snapshot);
  const tracks = variant === undefined ? [] : orderedTracks(variant);
  const labels = trackLabels(tracks);
  const captionTracks = tracks.filter((track) => track.kind === "caption");
  const withCaptions = captionTracks.filter((track) => captionCuesOfTrack(track).length > 0);
  const [choice, setChoice] = useState("");
  const [pending, setPending] = useState<{ name: string; contents: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const fileId = useId();
  const trackId = useId();
  if (snapshot === null) return null;
  const target = choice === "" ? (captionTracks[0]?.id ?? "new") : choice;
  const existing = captionTracks.find((track) => track.id === target)?.clips.length ?? 0;

  function importNow(contents: string): void {
    setBusy(true);
    setPending(null);
    void store.importCaptionFile(contents, target).then(() => {
      setBusy(false);
      if (input.current !== null) input.current.value = "";
    });
  }

  return (
    <div className="panel-card" role="group" aria-label="Caption files">
      <h4>Caption files</h4>
      {withCaptions.length === 0 ? (
        <p className="hint">
          Captions on the timeline can be saved as SRT or WebVTT files, for YouTube or a course
          platform. There are none yet.
        </p>
      ) : (
        withCaptions.map((track) => {
          const label = labels.get(track.id) ?? track.id;
          return (
            <div key={track.id} className="caption-file-row">
              <span>
                {label} ({captionCuesOfTrack(track).length} captions)
              </span>
              {(["srt", "vtt"] as const).map((format) => (
                <button
                  key={format}
                  type="button"
                  aria-label={`Download ${label} as ${format === "srt" ? "SRT" : "WebVTT"}`}
                  onClick={() =>
                    download(
                      captionFileName(snapshot.name, label, format),
                      formatCaptionFile(format, captionCuesOfTrack(track)),
                      format === "srt" ? "application/x-subrip" : "text/vtt",
                    )
                  }
                >
                  {format === "srt" ? ".srt" : ".vtt"}
                </button>
              ))}
            </div>
          );
        })
      )}
      <div className="field">
        <label htmlFor={trackId}>Import onto</label>
        <select
          id={trackId}
          value={target}
          onChange={(event) => {
            setChoice(event.target.value);
            setPending(null);
          }}
        >
          {captionTracks.map((track) => (
            <option key={track.id} value={track.id}>
              {labels.get(track.id)} ({track.clips.length} captions)
            </option>
          ))}
          <option value="new">New caption track</option>
        </select>
      </div>
      <div className="field">
        <label htmlFor={fileId}>Import a caption file (.srt or .vtt)</label>
        <input
          id={fileId}
          ref={input}
          type="file"
          accept=".srt,.vtt,text/vtt,application/x-subrip"
          disabled={busy}
          onChange={(event) => {
            const file = event.target.files?.[0];
            setProblem(null);
            if (file === undefined) return;
            if (file.size > MAX_CAPTION_FILE_CHARS * 4) {
              setProblem("The caption file is too large.");
              return;
            }
            void readText(file).then((contents) => {
              if (existing > 0) setPending({ name: file.name, contents });
              else importNow(contents);
            });
          }}
        />
      </div>
      {problem !== null ? (
        <p role="alert" className="inline-alert">
          {problem}
        </p>
      ) : null}
      {pending !== null ? (
        <span role="alert">
          {`Replace the ${String(existing)} caption${existing === 1 ? "" : "s"} on ${labels.get(target) ?? target} with ${pending.name}? You can undo this.`}{" "}
          <button type="button" onClick={() => importNow(pending.contents)}>
            Replace captions
          </button>{" "}
          <button
            type="button"
            onClick={() => {
              setPending(null);
              if (input.current !== null) input.current.value = "";
            }}
          >
            Keep current captions
          </button>
        </span>
      ) : null}
      <p className="hint">
        Imported captions keep their times, so the file should match the video from its start.
        Captions keep the style of the track they go on.
      </p>
    </div>
  );
}
