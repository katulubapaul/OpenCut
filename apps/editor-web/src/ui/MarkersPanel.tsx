import type { MarkerColor, MarkerV1 } from "@opencut/contracts";
import { markersOf } from "@opencut/timeline-core";
import { useId, useState } from "react";

import { TIMELINE_COMMAND_IDS } from "../commands/timeline-commands.js";
import { activeVariant } from "../store/editor-store.js";
import { youtubeChapters } from "../timeline/chapters.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { Icon } from "./icons.js";
import { formatTimecode } from "./timecode.js";

/*
 * The Markers tab: named points on the Timeline, such as chapter starts or things to fix.
 * Add one at the playhead (M), jump between them (Shift+M and Mod+Shift+M), name and
 * colour them, and copy them as YouTube chapters. Each change is one undoable edit.
 */

const COLORS: readonly { readonly id: MarkerColor; readonly name: string }[] = [
  { id: "blue", name: "Blue" },
  { id: "green", name: "Green" },
  { id: "yellow", name: "Yellow" },
  { id: "red", name: "Red" },
  { id: "purple", name: "Purple" },
];

function MarkerRow({ marker, variantId }: { marker: MarkerV1; variantId: string }) {
  const { store } = useEditor();
  const [draft, setDraft] = useState<string | null>(null);
  const labelId = useId();
  const colorId = useId();
  const name = marker.label === "" ? "Unnamed marker" : marker.label;
  const update = (change: Partial<MarkerV1>) =>
    void store.dispatchCommand({ type: "set_marker", variantId, marker: { ...marker, ...change } });
  const commitLabel = (value: string) => {
    setDraft(null);
    const label = value.trim().slice(0, 200);
    if (label !== marker.label) update({ label });
  };
  return (
    <li className="marker-row">
      <span className="marker-swatch" data-color={marker.color} aria-hidden="true" />
      <button
        type="button"
        className="marker-time"
        aria-label={`Go to ${name} at ${formatTimecode(marker.atUs)}`}
        onClick={() => store.setPlayhead(marker.atUs)}
      >
        {formatTimecode(marker.atUs)}
      </button>
      <label htmlFor={labelId} className="visually-hidden">
        Name of the marker at {formatTimecode(marker.atUs)}
      </label>
      <input
        id={labelId}
        type="text"
        maxLength={200}
        placeholder="Name"
        value={draft ?? marker.label}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={(event) => commitLabel(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") commitLabel(event.currentTarget.value);
          if (event.key === "Escape") setDraft(null);
        }}
      />
      <label htmlFor={colorId} className="visually-hidden">
        Colour of {name}
      </label>
      <select
        id={colorId}
        value={marker.color}
        onChange={(event) => update({ color: event.target.value as MarkerColor })}
      >
        {COLORS.map((color) => (
          <option key={color.id} value={color.id}>
            {color.name}
          </option>
        ))}
      </select>
      <button
        type="button"
        aria-label={`Delete ${name}`}
        title="Delete marker"
        onClick={() =>
          void store.dispatchCommand({ type: "remove_marker", variantId, markerId: marker.id })
        }
      >
        <Icon name="trash" />
      </button>
    </li>
  );
}

function Chapters({ markers, durationUs }: { markers: readonly MarkerV1[]; durationUs: number }) {
  const [copied, setCopied] = useState("");
  const textId = useId();
  const chapters = youtubeChapters(markers, durationUs);
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(chapters.text);
      setCopied("Chapters copied. Paste them into the video's description on YouTube.");
    } catch {
      setCopied("The chapters could not be copied. Select the text and copy it instead.");
    }
  }
  return (
    <fieldset className="text-style-group">
      <legend>YouTube chapters</legend>
      <label htmlFor={textId} className="visually-hidden">
        YouTube chapters
      </label>
      <textarea id={textId} className="marker-chapters" readOnly value={chapters.text} />
      {chapters.problems.length > 0 ? (
        <ul className="hint" data-testid="chapter-problems">
          {chapters.problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      ) : (
        <p className="hint">YouTube will show these as chapters.</p>
      )}
      <div className="actions">
        <button type="button" onClick={() => void copy()}>
          Copy chapters
        </button>
      </div>
      <p role="status" className="visually-hidden">
        {copied}
      </p>
    </fieldset>
  );
}

export function MarkersPanel() {
  const { registry, commandContext } = useEditor();
  const snapshot = useEditorState((state) => state.project.snapshot);
  const variant = activeVariant(snapshot);
  if (variant === undefined) return null;
  const markers = markersOf(variant);
  return (
    <section aria-labelledby="markers-heading" className="markers-panel">
      <h3 id="markers-heading">Markers</h3>
      <div className="actions">
        <button
          type="button"
          className="button-large"
          aria-keyshortcuts="M"
          onClick={() => void registry.execute(TIMELINE_COMMAND_IDS.addMarker, commandContext)}
        >
          Add marker at playhead
        </button>
      </div>
      {markers.length === 0 ? (
        <p className="hint" data-testid="markers-empty">
          No markers yet. Press M to mark the playhead, for a chapter start or something to come
          back to. Shift+M goes to the next marker.
        </p>
      ) : (
        <>
          <ul className="marker-list" aria-label="Markers">
            {markers.map((marker) => (
              <MarkerRow key={marker.id} marker={marker} variantId={variant.id} />
            ))}
          </ul>
          <Chapters markers={markers} durationUs={variant.durationUs} />
        </>
      )}
    </section>
  );
}
