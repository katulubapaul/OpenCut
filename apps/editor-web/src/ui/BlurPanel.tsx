import { MAX_BLUR_STRENGTH_PX, type CanvasRegion, type ClipV1 } from "@opencut/contracts";
import { useState } from "react";

import { activeVariant } from "../store/editor-store.js";
import { buildAddBlur } from "../timeline/timeline-edits.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { NumberField } from "./fields.js";
import { PrivacyScan } from "./PrivacyScan.js";

/*
 * The Blur tab: add a blur at the playhead to hide a face, a name, or a screen, and set
 * its shape, the part of the picture it covers, and how strong it is. A blur hides what
 * is below it on the Timeline (the video and lower overlays). Each change is one edit.
 */

type BlurContent = Extract<NonNullable<ClipV1["generatedContent"]>, { type: "blur" }>;

const percent = (fraction: number) => Math.round(fraction * 1000) / 10;

function BlurEditor({
  variantId,
  trackId,
  clipId,
  content,
}: {
  variantId: string;
  trackId: string;
  clipId: string;
  content: BlurContent;
}) {
  const { store } = useEditor();
  const apply = (change: Partial<Omit<BlurContent, "type">>) =>
    void store.dispatchCommand({
      type: "update_blur",
      variantId,
      trackId,
      clipId,
      shape: change.shape ?? content.shape,
      region: change.region ?? content.region,
      strengthPx: change.strengthPx ?? content.strengthPx,
    });
  const region = (key: keyof CanvasRegion, value: number) =>
    apply({ region: { ...content.region, [key]: value / 100 } });
  return (
    <>
      <fieldset className="text-style-group">
        <legend>Shape</legend>
        <div className="speed-presets" role="group" aria-label="Blur shape">
          {(["rectangle", "ellipse"] as const).map((shape) => (
            <button
              key={shape}
              type="button"
              aria-pressed={content.shape === shape}
              onClick={() => apply({ shape })}
            >
              {shape === "rectangle" ? "Rectangle" : "Oval"}
            </button>
          ))}
        </div>
        <NumberField
          label="Strength (pixels)"
          value={content.strengthPx}
          min={1}
          max={MAX_BLUR_STRENGTH_PX}
          onCommit={(strengthPx) => apply({ strengthPx })}
        />
      </fieldset>
      <fieldset className="text-style-group">
        <legend>Area</legend>
        <p className="hint">In percent of the picture, from its top-left corner.</p>
        <div className="field-row">
          <NumberField
            label="Left (%)"
            value={percent(content.region.x)}
            min={-100}
            max={100}
            step={0.5}
            onCommit={(value) => region("x", value)}
          />
          <NumberField
            label="Top (%)"
            value={percent(content.region.y)}
            min={-100}
            max={100}
            step={0.5}
            onCommit={(value) => region("y", value)}
          />
        </div>
        <div className="field-row">
          <NumberField
            label="Width (%)"
            value={percent(content.region.width)}
            min={1}
            max={200}
            step={0.5}
            onCommit={(value) => region("width", value)}
          />
          <NumberField
            label="Height (%)"
            value={percent(content.region.height)}
            min={1}
            max={200}
            step={0.5}
            onCommit={(value) => region("height", value)}
          />
        </div>
        <p className="hint">
          The blur shows on the Preview as you change it. Trim it on the Timeline to set how long it
          lasts.
        </p>
      </fieldset>
    </>
  );
}

export function BlurPanel() {
  const { store } = useEditor();
  const snapshot = useEditorState((state) => state.project.snapshot);
  const selection = useEditorState((state) => state.selection.clips);
  const [error, setError] = useState<string | null>(null);
  const variant = activeVariant(snapshot);
  if (snapshot === null || variant === undefined) return null;
  const ref = selection.length === 1 ? selection[0] : undefined;
  const clip = variant.tracks
    .find((track) => track.id === ref?.trackId)
    ?.clips.find((item) => item.id === ref?.clipId);
  const content = clip?.generatedContent?.type === "blur" ? clip.generatedContent : null;

  async function add(): Promise<void> {
    setError(null);
    const current = store.getState().project.snapshot;
    if (current === null) return;
    const result = buildAddBlur(current, store.getState().playheadUs, {
      clipId: store.newId(),
      trackId: store.newId(),
    });
    if (!result.ok) {
      setError(result.reason);
      return;
    }
    for (const command of result.commands) {
      if (!(await store.dispatchCommand(command))) return;
    }
    const added = result.commands.at(-1);
    if (added?.type === "add_clip") {
      store.setSelection([{ trackId: result.trackId, clipId: added.clip.id }]);
    }
  }

  return (
    <section aria-labelledby="blur-heading" className="blur-panel">
      <h3 id="blur-heading">Blur</h3>
      <div className="actions">
        <button type="button" className="button-large" onClick={() => void add()}>
          Add blur at playhead
        </button>
      </div>
      {error !== null ? (
        <p role="alert" className="inline-alert">
          {error}
        </p>
      ) : null}
      {ref !== undefined &&
      clip !== undefined &&
      snapshot.assets[clip.assetId ?? ""]?.kind === "video" ? (
        <PrivacyScan key={`${ref.trackId}:${ref.clipId}`} clipRef={ref} />
      ) : null}
      {ref !== undefined && content !== null ? (
        <BlurEditor
          key={`${ref.trackId}:${ref.clipId}`}
          variantId={variant.id}
          trackId={ref.trackId}
          clipId={ref.clipId}
          content={content}
        />
      ) : (
        <p className="hint" data-testid="blur-selection-hint">
          Hide a face, a name, or a screen: add a blur at the playhead, then set where it is. It
          blurs everything below it on the Timeline for 3 seconds; trim it to change that. Select a
          blur on the Timeline to change it, or a screen recording to find private information in
          it.
        </p>
      )}
    </section>
  );
}

/** A dashed outline of the selected blur's area on the Preview, while paused. */
export function BlurOutline() {
  const snapshot = useEditorState((state) => state.project.snapshot);
  const selection = useEditorState((state) => state.selection.clips);
  const playheadUs = useEditorState((state) => state.playheadUs);
  const playing = useEditorState((state) => state.preview.status === "playing");
  const variant = activeVariant(snapshot);
  const ref = selection.length === 1 ? selection[0] : undefined;
  const clip = variant?.tracks
    .find((track) => track.id === ref?.trackId)
    ?.clips.find((item) => item.id === ref?.clipId);
  const content = clip?.generatedContent?.type === "blur" ? clip.generatedContent : null;
  if (clip === undefined || content === null || playing) return null;
  if (
    playheadUs < clip.timelineStartUs ||
    playheadUs >= clip.timelineStartUs + clip.timelineDurationUs
  ) {
    return null;
  }
  const { region } = content;
  return (
    <div
      className="blur-outline"
      data-testid="blur-outline"
      data-shape={content.shape}
      aria-hidden="true"
      style={{
        left: `${String(region.x * 100)}%`,
        top: `${String(region.y * 100)}%`,
        width: `${String(region.width * 100)}%`,
        height: `${String(region.height * 100)}%`,
      }}
    />
  );
}
