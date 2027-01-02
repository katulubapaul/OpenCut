import {
  DEFAULT_CHROMA_KEY,
  keyColorStrength,
  MIN_KEY_COLOR_STRENGTH,
  type ChromaKeyV1,
  type ClipV1,
  type ProjectSnapshotV1,
  type TimelineVariantV1,
} from "@opencut/contracts";
import { useEffect, useState, type MouseEvent, type RefObject } from "react";

import { activeVariant } from "../store/editor-store.js";
import { orderedTracks } from "../timeline/timeline-geometry.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { SettledSlider } from "./fields.js";

/*
 * Green screen, in the Clip tab: the backdrop colour of a video or picture (a green or
 * blue screen) is made see-through, so whatever is on the track below shows behind the
 * person. The colour is best picked from the Preview, where the clip then shows its
 * backdrop until a point is clicked. The sliders tune how much of the backdrop goes, how
 * soft the edge is, and how much green glow is taken off the person.
 */

const PRESETS: readonly { readonly color: string; readonly name: string }[] = [
  { color: "#00b140", name: "Green screen" },
  { color: "#0047bb", name: "Blue screen" },
];

/** Whether anything is drawn below the Clip's track, so the backdrop has something to show. */
export function hasPictureBelow(
  snapshot: ProjectSnapshotV1,
  variant: TimelineVariantV1,
  trackId: string,
  clip: ClipV1,
): boolean {
  const tracks = orderedTracks(variant);
  const index = tracks.findIndex((track) => track.id === trackId);
  const endUs = clip.timelineStartUs + clip.timelineDurationUs;
  return tracks.slice(0, Math.max(0, index)).some(
    (track) =>
      track.kind !== "audio" &&
      track.kind !== "caption" &&
      track.clips.some((other) => {
        const asset = other.assetId === null ? undefined : snapshot.assets[other.assetId];
        return (
          (asset?.kind === "video" || asset?.kind === "image") &&
          other.timelineStartUs < endUs &&
          other.timelineStartUs + other.timelineDurationUs > clip.timelineStartUs
        );
      }),
  );
}

export function GreenScreenEditor({
  variantId,
  trackId,
  clip,
}: {
  variantId: string;
  trackId: string;
  clip: ClipV1;
}) {
  const { store } = useEditor();
  const snapshot = useEditorState((state) => state.project.snapshot);
  const picking = useEditorState(
    (state) => state.keyColorPick?.clipId === clip.id && state.keyColorPick.trackId === trackId,
  );
  const key = clip.chromaKey ?? null;
  const [colorError, setColorError] = useState<string | null>(null);
  const apply = (next: ChromaKeyV1 | null) =>
    void store.dispatchCommand({
      type: "set_clip_chroma_key",
      variantId,
      trackId,
      clipId: clip.id,
      chromaKey: next,
    });
  const setColor = (color: string) => {
    if (keyColorStrength(color) < MIN_KEY_COLOR_STRENGTH) {
      setColorError(
        "That colour is almost grey, so people would be removed too. Pick the backdrop itself.",
      );
      return;
    }
    setColorError(null);
    apply({ ...(key ?? DEFAULT_CHROMA_KEY), color });
  };
  const variant = activeVariant(snapshot);
  const below =
    snapshot !== null && variant !== undefined && hasPictureBelow(snapshot, variant, trackId, clip);

  return (
    <fieldset className="text-style-group green-screen">
      <legend>Green screen</legend>
      <div className="field field-inline">
        <input
          id={`key-on-${clip.id}`}
          type="checkbox"
          checked={key !== null}
          onChange={(event) => apply(event.target.checked ? { ...DEFAULT_CHROMA_KEY } : null)}
        />
        <label htmlFor={`key-on-${clip.id}`}>Remove the backdrop colour</label>
      </div>
      {key === null ? (
        <p className="hint">
          For a video filmed in front of a green or blue screen: the screen becomes see-through, and
          what is on the track below shows behind you.
        </p>
      ) : (
        <>
          <div className="field field-inline">
            <span className="key-swatch" style={{ background: key.color }} aria-hidden="true" />
            <label htmlFor={`key-color-${clip.id}`}>Backdrop colour</label>
            <input
              id={`key-color-${clip.id}`}
              type="color"
              value={key.color}
              onChange={(event) => setColor(event.target.value)}
            />
          </div>
          <div className="actions">
            <button
              type="button"
              aria-pressed={picking}
              className={picking ? "button-primary" : undefined}
              onClick={() => store.setKeyColorPick(picking ? null : { trackId, clipId: clip.id })}
            >
              {picking ? "Click the backdrop in the Preview…" : "Pick from the Preview"}
            </button>
            {PRESETS.map((preset) => (
              <button key={preset.color} type="button" onClick={() => setColor(preset.color)}>
                {preset.name}
              </button>
            ))}
          </div>
          {colorError === null ? null : (
            <p role="alert" className="inline-alert">
              {colorError}
            </p>
          )}
          <SettledSlider
            label="Shades removed"
            value={key.similarity}
            min={0}
            max={100}
            onCommit={(similarity) => apply({ ...key, similarity })}
          />
          <SettledSlider
            label="Edge softness"
            value={key.softness}
            min={0}
            max={100}
            onCommit={(softness) => apply({ ...key, softness })}
          />
          <SettledSlider
            label="Remove colour glow"
            value={key.spill}
            min={0}
            max={100}
            onCommit={(spill) => apply({ ...key, spill })}
          />
          <p className="hint" data-testid="key-hint">
            {below
              ? "Raise “Shades removed” if patches of the backdrop stay, lower it if parts of you disappear. The export matches the Preview."
              : "Nothing is on a track below this clip, so the backdrop turns black. Put a picture or video on a track below it."}
          </p>
        </>
      )}
    </fieldset>
  );
}

/** The average colour of a few pixels around a point of a 2D canvas, as #rrggbb. */
export function sampleCanvas(canvas: HTMLCanvasElement, x: number, y: number): string | null {
  const context = canvas.getContext("2d");
  if (context === null) return null;
  const size = 5;
  const left = Math.max(0, Math.min(canvas.width - size, Math.round(x) - 2));
  const top = Math.max(0, Math.min(canvas.height - size, Math.round(y) - 2));
  let data: Uint8ClampedArray;
  try {
    data = context.getImageData(left, top, size, size).data;
  } catch {
    return null;
  }
  const sum = [0, 0, 0];
  for (let i = 0; i < data.length; i += 4) {
    for (let channel = 0; channel < 3; channel += 1) sum[channel]! += data[i + channel]!;
  }
  const count = data.length / 4;
  return `#${sum
    .map((value) =>
      Math.round(value / count)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

/**
 * Over the Preview while a backdrop colour is picked: a crosshair, and a click takes the
 * colour under it (the clip shows its backdrop meanwhile). Escape stops picking.
 */
export function KeyColorPicker({ canvas }: { canvas: RefObject<HTMLCanvasElement | null> }) {
  const { store } = useEditor();
  const pick = useEditorState((state) => state.keyColorPick);
  const snapshot = useEditorState((state) => state.project.snapshot);
  const [grey, setGrey] = useState(false);
  useEffect(() => {
    if (pick === null) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") store.setKeyColorPick(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [pick, store]);
  if (pick === null) return null;
  const clip = activeVariant(snapshot)
    ?.tracks.find((track) => track.id === pick.trackId)
    ?.clips.find((item) => item.id === pick.clipId);
  const onClick = (event: MouseEvent<HTMLDivElement>) => {
    const element = canvas.current;
    if (element === null || clip === undefined) return;
    const box = element.getBoundingClientRect();
    const color = sampleCanvas(
      element,
      ((event.clientX - box.left) / box.width) * element.width,
      ((event.clientY - box.top) / box.height) * element.height,
    );
    if (color !== null && keyColorStrength(color) < MIN_KEY_COLOR_STRENGTH) {
      // Not a backdrop: keep picking.
      setGrey(true);
      return;
    }
    setGrey(false);
    store.setKeyColorPick(null);
    if (color === null) return;
    void store.dispatchCommand({
      type: "set_clip_chroma_key",
      variantId: store.getState().project.snapshot?.activeVariantId ?? "",
      trackId: pick.trackId,
      clipId: pick.clipId,
      chromaKey: { ...(clip.chromaKey ?? DEFAULT_CHROMA_KEY), color },
    });
  };
  return (
    <div
      className="key-picker"
      data-testid="key-picker"
      role="button"
      tabIndex={-1}
      aria-label="Click the backdrop colour"
      onClick={onClick}
    >
      <span className="key-picker-hint" role="status">
        {grey
          ? "That spot is almost grey. Click the green or blue backdrop. Esc cancels."
          : "Click the backdrop. Esc cancels."}
      </span>
    </div>
  );
}
