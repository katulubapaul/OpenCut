import type { ClipAnimationV1, KeyframeV1, TimelineVariantV1 } from "@opencut/contracts";
import {
  DEFAULT_ENTRANCE_EASING,
  EASING_NAMES,
  EASINGS,
  EMPHASIS_NAMES,
  EMPHASIS_PRESETS,
  ENTRANCE_NAMES,
  ENTRANCE_PRESETS,
  type EmphasisPreset,
  type EntrancePreset,
} from "@opencut/motion";
import { IDENTITY_TRANSFORM } from "@opencut/preview-engine";
import { useId, useState } from "react";

import {
  EMPTY_ANIMATION,
  isEmptyAnimation,
  KEYFRAME_NAMES,
  keyframeText,
  valueAt,
  withKeyframe,
  type KeyframeProperty,
} from "../overlays/animation-edit.js";
import { canvasOf, type OverlayRef } from "../overlays/overlay-geometry.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { NumberField } from "./fields.js";
import { formatTimecode } from "./timecode.js";

/*
 * Animation of a Text Overlay or a picture on a graphics Track (Requirements 7.1 to 7.4,
 * 7.7, 7.8): In and Out animations with their length and Easing, a looping Emphasis with
 * its speed and strength, and Keyframes for position, size, rotation, and opacity added
 * at the playhead. Each change is one undoable edit. "Play animation" plays the overlay
 * in the Preview from its start to its end and leaves the playhead where it was.
 */

const TEXT_ONLY: ReadonlySet<EntrancePreset> = new Set([
  "typewriter",
  "word_by_word",
  "letters_rise",
]);

function Entrance({
  label,
  value,
  forText,
  maxUs,
  onChange,
}: {
  label: "In" | "Out";
  value: ClipAnimationV1["in"];
  forText: boolean;
  maxUs: number;
  onChange: (next: ClipAnimationV1["in"]) => void;
}) {
  const ids = { preset: useId(), easing: useId() };
  return (
    <div className="field-row">
      <div className="field">
        <label htmlFor={ids.preset}>{label === "In" ? "In animation" : "Out animation"}</label>
        <select
          id={ids.preset}
          value={value?.preset ?? ""}
          onChange={(event) => {
            const preset = event.target.value as EntrancePreset | "";
            onChange(
              preset === ""
                ? null
                : {
                    preset,
                    durationUs: Math.min(value?.durationUs ?? 500_000, maxUs),
                    // A new In preset brings its own Easing (pop overshoots, a fade
                    // eases out); an Out keeps the one chosen.
                    easing:
                      label === "In"
                        ? DEFAULT_ENTRANCE_EASING[preset]
                        : (value?.easing ?? "ease_in"),
                  },
            );
          }}
        >
          <option value="">None</option>
          {ENTRANCE_PRESETS.filter((preset) => forText || !TEXT_ONLY.has(preset)).map((preset) => (
            <option key={preset} value={preset}>
              {ENTRANCE_NAMES[preset]}
            </option>
          ))}
        </select>
      </div>
      <NumberField
        label={`${label} length (seconds)`}
        value={(value?.durationUs ?? 500_000) / 1_000_000}
        min={0.05}
        max={maxUs / 1_000_000}
        step={0.1}
        disabled={value === null}
        onCommit={(seconds) =>
          value !== null && onChange({ ...value, durationUs: Math.round(seconds * 1_000_000) })
        }
      />
      <div className="field">
        <label htmlFor={ids.easing}>{label} easing</label>
        <select
          id={ids.easing}
          value={value?.easing ?? "ease_out"}
          disabled={value === null}
          onChange={(event) =>
            value !== null &&
            onChange({ ...value, easing: event.target.value as (typeof EASINGS)[number] })
          }
        >
          {EASINGS.map((easing) => (
            <option key={easing} value={easing}>
              {EASING_NAMES[easing]}
            </option>
          ))}
        </select>
      </div>
    </div>
  );
}

function Keyframes({
  animation,
  clipStartUs,
  durationUs,
  canvas,
  onChange,
}: {
  animation: ClipAnimationV1;
  clipStartUs: number;
  durationUs: number;
  canvas: { width: number; height: number };
  onChange: (next: ClipAnimationV1) => void;
}) {
  const { store } = useEditor();
  if (animation.keyframes.length === 0) {
    return <p className="hint">No Keyframes yet.</p>;
  }
  return (
    <ul className="keyframe-list" aria-label="Keyframes">
      {animation.keyframes.map((keyframe, index) => (
        <KeyframeRow
          key={`${keyframe.property}-${String(keyframe.atUs)}`}
          keyframe={keyframe}
          canvas={canvas}
          durationUs={durationUs}
          onGo={() => store.setPlayhead(clipStartUs + keyframe.atUs)}
          onChange={(next) =>
            onChange({
              ...animation,
              keyframes: animation.keyframes
                .map((item, other) => (other === index ? next : item))
                .sort((a, b) => a.atUs - b.atUs || a.property.localeCompare(b.property)),
            })
          }
          onDelete={() =>
            onChange({
              ...animation,
              keyframes: animation.keyframes.filter((_, other) => other !== index),
            })
          }
        />
      ))}
    </ul>
  );
}

function KeyframeRow({
  keyframe,
  canvas,
  durationUs,
  onGo,
  onChange,
  onDelete,
}: {
  keyframe: KeyframeV1;
  canvas: { width: number; height: number };
  durationUs: number;
  onGo: () => void;
  onChange: (next: KeyframeV1) => void;
  onDelete: () => void;
}) {
  const easingId = useId();
  const name = `${KEYFRAME_NAMES[keyframe.property]} at ${formatTimecode(keyframe.atUs)}`;
  return (
    <li className="keyframe-row">
      <button type="button" className="link-button" onClick={onGo} title="Move the playhead here">
        {name}
      </button>
      <span>{keyframeText(keyframe.property, keyframe.value, canvas)}</span>
      <NumberField
        label={`Time of ${name} (seconds into the clip)`}
        value={keyframe.atUs / 1_000_000}
        min={0}
        max={durationUs / 1_000_000}
        step={0.1}
        onCommit={(seconds) => onChange({ ...keyframe, atUs: Math.round(seconds * 1_000_000) })}
      />
      <div className="field">
        <label htmlFor={easingId} className="visually-hidden">
          Easing after {name}
        </label>
        <select
          id={easingId}
          value={keyframe.easing}
          onChange={(event) =>
            onChange({ ...keyframe, easing: event.target.value as KeyframeV1["easing"] })
          }
        >
          {EASINGS.map((easing) => (
            <option key={easing} value={easing}>
              {EASING_NAMES[easing]}
            </option>
          ))}
        </select>
      </div>
      <button type="button" aria-label={`Delete ${name}`} onClick={onDelete}>
        Delete
      </button>
    </li>
  );
}

export function AnimationControls({
  variant,
  target,
}: {
  variant: TimelineVariantV1;
  target: OverlayRef;
}) {
  const { store } = useEditor();
  const playheadUs = useEditorState((state) => state.playheadUs);
  const previewing = useEditorState((state) => state.animationPreview !== null);
  const ids = { emphasis: useId(), property: useId() };
  const [property, setProperty] = useState<KeyframeProperty | "position">("position");
  const clip = variant.tracks
    .find((track) => track.id === target.trackId)
    ?.clips.find((item) => item.id === target.clipId);
  if (clip === undefined) return null;
  const animation = clip.animation ?? EMPTY_ANIMATION;
  const forText = clip.generatedContent?.type === "text";
  const canvas = canvasOf(variant);
  const atUs = playheadUs - clip.timelineStartUs;
  const inside = atUs >= 0 && atUs <= clip.timelineDurationUs;
  const set = (next: ClipAnimationV1) =>
    void store.dispatchCommand({
      type: "set_clip_animation",
      variantId: variant.id,
      trackId: target.trackId,
      clipId: target.clipId,
      animation: isEmptyAnimation(next) ? null : next,
    });
  const addKeyframes = () => {
    if (!inside) return;
    const base = clip.transform ?? IDENTITY_TRANSFORM;
    const properties: KeyframeProperty[] = property === "position" ? ["x", "y"] : [property];
    let next: ClipAnimationV1 = animation;
    for (const item of properties) {
      next = withKeyframe(next, {
        atUs,
        property: item,
        value: valueAt(clip, base, item, atUs),
        easing: "ease_in_out",
      });
    }
    set(next);
  };
  const emphasis = animation.emphasis;
  return (
    <fieldset className="text-style-group animation-controls" data-testid="animation-controls">
      <legend>Animation</legend>
      <Entrance
        label="In"
        value={animation.in}
        forText={forText}
        maxUs={clip.timelineDurationUs}
        onChange={(next) => set({ ...animation, in: next })}
      />
      <Entrance
        label="Out"
        value={animation.out}
        forText={forText}
        maxUs={clip.timelineDurationUs}
        onChange={(next) => set({ ...animation, out: next })}
      />
      <div className="field-row">
        <div className="field">
          <label htmlFor={ids.emphasis}>Emphasis (loops between In and Out)</label>
          <select
            id={ids.emphasis}
            value={emphasis?.preset ?? ""}
            onChange={(event) => {
              const preset = event.target.value as EmphasisPreset | "";
              set({
                ...animation,
                emphasis:
                  preset === ""
                    ? null
                    : {
                        preset,
                        periodUs: emphasis?.periodUs ?? 1_000_000,
                        strength: emphasis?.strength ?? 0.6,
                      },
              });
            }}
          >
            <option value="">None</option>
            {EMPHASIS_PRESETS.map((preset) => (
              <option key={preset} value={preset}>
                {EMPHASIS_NAMES[preset]}
              </option>
            ))}
          </select>
        </div>
        <NumberField
          label="Speed (seconds per loop)"
          value={(emphasis?.periodUs ?? 1_000_000) / 1_000_000}
          min={0.05}
          max={60}
          step={0.1}
          disabled={emphasis === null}
          onCommit={(seconds) =>
            emphasis !== null &&
            set({
              ...animation,
              emphasis: { ...emphasis, periodUs: Math.round(seconds * 1_000_000) },
            })
          }
        />
        <NumberField
          label="Strength (%)"
          value={(emphasis?.strength ?? 0.6) * 100}
          min={0}
          max={100}
          step={10}
          disabled={emphasis === null}
          onCommit={(value) =>
            emphasis !== null &&
            set({ ...animation, emphasis: { ...emphasis, strength: value / 100 } })
          }
        />
      </div>
      <h5>Keyframes</h5>
      <div className="field-row">
        <div className="field">
          <label htmlFor={ids.property}>Keyframe for</label>
          <select
            id={ids.property}
            value={property}
            onChange={(event) => setProperty(event.target.value as KeyframeProperty | "position")}
          >
            <option value="position">Position</option>
            <option value="scale">Size</option>
            <option value="rotation">Rotation</option>
            <option value="opacity">Opacity</option>
          </select>
        </div>
        <div className="field field-end">
          <button type="button" disabled={!inside} onClick={addKeyframes}>
            Add keyframe at playhead
          </button>
        </div>
      </div>
      {inside ? null : (
        <p className="hint">Move the playhead into the clip to add a keyframe there.</p>
      )}
      <Keyframes
        animation={animation}
        clipStartUs={clip.timelineStartUs}
        durationUs={clip.timelineDurationUs}
        canvas={canvas}
        onChange={set}
      />
      <p className="hint">
        With Keyframes, moving or resizing the overlay at the playhead sets a Keyframe there.
      </p>
      <div className="actions">
        <button
          type="button"
          onClick={() =>
            previewing ? store.stopAnimationPreview() : store.previewAnimation(target)
          }
        >
          {previewing ? "Stop" : "Play animation"}
        </button>
      </div>
    </fieldset>
  );
}
