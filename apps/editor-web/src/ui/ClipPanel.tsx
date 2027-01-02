import {
  clipSpeed,
  MAX_FREEZE_FRAME_US,
  MIN_FREEZE_FRAME_US,
  MAX_CLIP_SPEED,
  MIN_CLIP_SPEED,
  timelineDurationAtSpeed,
  isNeutralColor,
  NO_COLOR_ADJUSTMENTS,
  type ClipV1,
  type ColorAdjustmentsV1,
  type ProjectSnapshotV1,
} from "@opencut/contracts";
import { useId, useState } from "react";

import { activeVariant } from "../store/editor-store.js";
import { GreenScreenEditor } from "./GreenScreen.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { NumberField, SettledSlider } from "./fields.js";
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

const DEFAULT_FREEZE_US = 2_000_000;

function FreezeFrameEditor({
  trackId,
  clip,
  announce,
}: {
  trackId: string;
  clip: ClipV1;
  /** Kept by the tab, as the held picture is selected afterwards and this form goes. */
  announce: (message: string) => void;
}) {
  const { store } = useEditor();
  const playheadUs = useEditorState((state) => state.playheadUs);
  const [durationUs, setDurationUs] = useState(DEFAULT_FREEZE_US);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inside =
    playheadUs >= clip.timelineStartUs &&
    playheadUs < clip.timelineStartUs + clip.timelineDurationUs;

  async function hold(): Promise<void> {
    setWorking(true);
    setError(null);
    announce("");
    const atUs = store.getState().playheadUs;
    const result = await store.insertFreezeFrame({ trackId, clipId: clip.id }, atUs, durationUs);
    setWorking(false);
    if (result.ok) {
      announce(
        `Froze the frame at ${formatTimecode(atUs)} for ${formatTimecode(durationUs)}. The rest of the clip plays after it.`,
      );
    } else {
      setError(`The frame was not held. ${result.error?.message ?? "Try again."}`);
    }
  }

  return (
    <fieldset className="text-style-group">
      <legend>Freeze frame</legend>
      <div className="field-row">
        <NumberField
          label="Hold for (seconds)"
          value={durationUs / 1_000_000}
          min={MIN_FREEZE_FRAME_US / 1_000_000}
          max={MAX_FREEZE_FRAME_US / 1_000_000}
          step={0.1}
          onCommit={(value) => setDurationUs(Math.round(value * 1_000_000))}
        />
      </div>
      <div className="actions">
        <button
          type="button"
          disabled={!inside || working}
          aria-busy={working}
          onClick={() => void hold()}
        >
          {working ? "Saving the frame…" : `Freeze frame at ${formatTimecode(playheadUs)}`}
        </button>
      </div>
      <p className="hint">
        {inside
          ? "The picture at the playhead is held, and the clip carries on after it. Later clips on this track move along to make room. The sound pauses during the freeze."
          : "Move the playhead onto this clip to choose the frame to hold."}
      </p>
      {error !== null ? (
        <p role="alert" className="inline-alert">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}

const COLOR_FIELDS: readonly {
  readonly key: keyof ColorAdjustmentsV1;
  readonly label: string;
}[] = [
  { key: "brightness", label: "Brightness" },
  { key: "contrast", label: "Contrast" },
  { key: "saturation", label: "Saturation" },
  { key: "temperature", label: "Temperature (cool to warm)" },
];

/** True when the Clip shows a picture, so its colours can be corrected. */
export function clipHasColor(snapshot: ProjectSnapshotV1, clip: ClipV1): boolean {
  const asset = clip.assetId === null ? undefined : snapshot.assets[clip.assetId];
  return asset?.kind === "video" || asset?.kind === "image";
}

function ColorEditor({
  variantId,
  trackId,
  clip,
}: {
  variantId: string;
  trackId: string;
  clip: ClipV1;
}) {
  const { store } = useEditor();
  const color = clip.color ?? NO_COLOR_ADJUSTMENTS;
  const apply = (next: ColorAdjustmentsV1 | null) =>
    void store.dispatchCommand({
      type: "set_clip_color",
      variantId,
      trackId,
      clipId: clip.id,
      color: next,
    });
  return (
    <fieldset className="text-style-group">
      <legend>Colour</legend>
      {COLOR_FIELDS.map((field) => (
        <SettledSlider
          key={field.key}
          label={field.label}
          value={color[field.key]}
          min={-100}
          max={100}
          format={(value) => (value > 0 ? `+${String(value)}` : String(value))}
          onCommit={(value) => apply({ ...color, [field.key]: value })}
        />
      ))}
      <div className="actions">
        <button type="button" disabled={isNeutralColor(clip.color)} onClick={() => apply(null)}>
          Reset colour
        </button>
      </div>
      <p className="hint">
        Each runs from -100 to 100; 0 leaves the clip&rsquo;s own colours. The export shows the same
        colours as the Preview.
      </p>
    </fieldset>
  );
}

export function ClipPanel() {
  const [announcement, setAnnouncement] = useState("");
  const snapshot = useEditorState((state) => state.project.snapshot);
  const selection = useEditorState((state) => state.selection.clips);
  const variant = activeVariant(snapshot);
  if (snapshot === null || variant === undefined) return null;
  const ref = selection.length === 1 ? selection[0] : undefined;
  const track = variant.tracks.find((item) => item.id === ref?.trackId);
  const clip = track?.clips.find((item) => item.id === ref?.clipId);
  const editable = clip !== undefined && clipHasSpeed(snapshot, clip);
  const colorable = clip !== undefined && clipHasColor(snapshot, clip);
  return (
    <section aria-labelledby="clip-heading" className="clip-panel">
      <h3 id="clip-heading">Clip</h3>
      {track !== undefined && clip !== undefined && colorable ? (
        <ColorEditor
          key={`color:${track.id}:${clip.id}`}
          variantId={variant.id}
          trackId={track.id}
          clip={clip}
        />
      ) : null}
      {track !== undefined && clip !== undefined && colorable ? (
        <GreenScreenEditor
          key={`key:${track.id}:${clip.id}`}
          variantId={variant.id}
          trackId={track.id}
          clip={clip}
        />
      ) : null}
      {track !== undefined && clip !== undefined && editable ? (
        <>
          <SpeedEditor
            key={`${track.id}:${clip.id}`}
            snapshot={snapshot}
            trackId={track.id}
            clip={clip}
          />
          {track.kind === "video" && snapshot.assets[clip.assetId ?? ""]?.kind === "video" ? (
            <FreezeFrameEditor
              key={`freeze:${track.id}:${clip.id}`}
              trackId={track.id}
              clip={clip}
              announce={setAnnouncement}
            />
          ) : null}
        </>
      ) : (
        <p className="hint" data-testid="clip-selection-hint">
          {clip !== undefined && colorable
            ? "Pictures have no speed; select a video or audio clip to play it faster or slower."
            : clip !== undefined
              ? "Text has no speed or colour correction. Select a video, audio, or picture clip."
              : "Select a clip on the timeline to correct its colour (video and pictures) or play it faster or slower (video and audio)."}
        </p>
      )}
      <p role="status" className="visually-hidden">
        {announcement}
      </p>
    </section>
  );
}
