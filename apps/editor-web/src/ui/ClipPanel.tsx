import {
  clipSpeed,
  MAX_CLIP_SPEED,
  MIN_CLIP_SPEED,
  timelineDurationAtSpeed,
  type ClipV1,
  type ProjectSnapshotV1,
} from "@opencut/contracts";
import { useId, useState } from "react";

import { activeVariant } from "../store/editor-store.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { NumberField } from "./fields.js";
import { clipName } from "./Timeline.js";
import { formatTimecode } from "./timecode.js";

/*
 * The Clip tab: how fast the selected video or audio Clip plays. Each change is one
 * undoable edit. The sound keeps its pitch at every speed.
 */

const PRESETS = [25, 50, 75, 100, 150, 200, 400] as const;
const RIPPLE_KEY = "opencut.speed.ripple";

/** True when the Clip can change speed: it plays a video or audio file. */
export function clipHasSpeed(snapshot: ProjectSnapshotV1, clip: ClipV1): boolean {
  const asset = clip.assetId === null ? undefined : snapshot.assets[clip.assetId];
  return asset?.kind === "video" || asset?.kind === "audio";
}

/** Speed as a whole percentage, as the field shows it. */
export function speedPercent(
  clip: Pick<ClipV1, "sourceDurationUs" | "timelineDurationUs">,
): number {
  return Math.round(clipSpeed(clip) * 100);
}

function readRipple(): boolean {
  try {
    return localStorage.getItem(RIPPLE_KEY) !== "false";
  } catch {
    return true;
  }
}

function SpeedEditor({
  snapshot,
  trackId,
  clip,
}: {
  snapshot: ProjectSnapshotV1;
  trackId: string;
  clip: ClipV1;
}) {
  const { store } = useEditor();
  const [ripple, setRipple] = useState(readRipple);
  const [error, setError] = useState<string | null>(null);
  const rippleId = useId();
  const percent = speedPercent(clip);

  async function apply(nextPercent: number): Promise<void> {
    setError(null);
    const speed = Math.min(MAX_CLIP_SPEED, Math.max(MIN_CLIP_SPEED, nextPercent / 100));
    const done = await store.dispatchCommand({
      type: "set_clip_speed",
      variantId: snapshot.activeVariantId,
      trackId,
      clipId: clip.id,
      speed,
      ripple,
    });
    if (!done && !ripple) {
      setError(
        "At this speed the clip would cover the clip after it. Turn on “Move later clips”, or move that clip first.",
      );
    }
  }

  return (
    <>
      <p className="audio-clip-name">{clipName(snapshot, clip)}</p>
      <fieldset className="text-style-group">
        <legend>Speed</legend>
        <div className="speed-presets" role="group" aria-label="Speed presets">
          {PRESETS.map((preset) => (
            <button
              key={preset}
              type="button"
              aria-pressed={percent === preset}
              onClick={() => void apply(preset)}
            >
              {preset}%
            </button>
          ))}
        </div>
        <div className="field-row">
          <NumberField
            label="Speed (%)"
            value={percent}
            min={MIN_CLIP_SPEED * 100}
            max={MAX_CLIP_SPEED * 100}
            onCommit={(value) => void apply(Math.round(value))}
          />
          <div className="field">
            <span className="field-label">Length</span>
            <span className="speed-length" data-testid="speed-length">
              {formatTimecode(clip.timelineDurationUs)}
            </span>
          </div>
        </div>
        <div className="field field-inline">
          <input
            id={rippleId}
            type="checkbox"
            checked={ripple}
            onChange={(event) => {
              setRipple(event.target.checked);
              try {
                localStorage.setItem(RIPPLE_KEY, String(event.target.checked));
              } catch {
                // The choice is not kept; speed changes still work.
              }
            }}
          />
          <label htmlFor={rippleId}>Move later clips on this track</label>
        </div>
        <p className="hint">
          At {percent === 100 ? "100%" : `${String(percent)}%`} the clip plays its{" "}
          {formatTimecode(clip.sourceDurationUs)} of source in{" "}
          {formatTimecode(clip.timelineDurationUs)}. The sound keeps its pitch. A clip at 50% is{" "}
          {formatTimecode(timelineDurationAtSpeed(clip.sourceDurationUs, 0.5))} long.
        </p>
        {error !== null ? (
          <p role="alert" className="inline-alert">
            {error}
          </p>
        ) : null}
      </fieldset>
    </>
  );
}

export function ClipPanel() {
  const snapshot = useEditorState((state) => state.project.snapshot);
  const selection = useEditorState((state) => state.selection.clips);
  const variant = activeVariant(snapshot);
  if (snapshot === null || variant === undefined) return null;
  const ref = selection.length === 1 ? selection[0] : undefined;
  const track = variant.tracks.find((item) => item.id === ref?.trackId);
  const clip = track?.clips.find((item) => item.id === ref?.clipId);
  const editable = clip !== undefined && clipHasSpeed(snapshot, clip);
  return (
    <section aria-labelledby="clip-heading" className="clip-panel">
      <h3 id="clip-heading">Clip</h3>
      {track !== undefined && clip !== undefined && editable ? (
        <SpeedEditor
          key={`${track.id}:${clip.id}`}
          snapshot={snapshot}
          trackId={track.id}
          clip={clip}
        />
      ) : (
        <p className="hint" data-testid="clip-selection-hint">
          {clip !== undefined
            ? "Pictures and text have no speed. Select a video or audio clip to play it faster or slower."
            : "Select a video or audio clip on the timeline to play it faster or slower."}
        </p>
      )}
    </section>
  );
}
