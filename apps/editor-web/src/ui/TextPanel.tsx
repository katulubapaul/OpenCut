import type { TextStyleV1, TimelineVariantV1 } from "@opencut/contracts";
import { BUNDLED_FONTS, bundledFont, clampWeight, DEFAULT_FONT_ID } from "@opencut/fonts";
import { TITLE_PRESETS } from "@opencut/timeline-core";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { TIMELINE_COMMAND_IDS } from "../commands/timeline-commands.js";
import { activeVariant } from "../store/editor-store.js";
import {
  browserStorage,
  customPresets,
  deletePreset,
  joinColour,
  savePreset,
  splitColour,
  textOverlaysOf,
  textStyleOf,
  type CustomTitlePreset,
  type TextOverlayRef,
} from "../text/text-styling.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { formatTimecode } from "./timecode.js";

/*
 * The Text tab (Requirements 5.1 to 5.3, 5.5, 8.1, 8.2, 8.4): add a Text Overlay at the
 * playhead, edit its text and Text Style, apply a Title Preset or a saved one, save the
 * current look as a preset for every Project, and copy the style to other Text Overlays.
 * Each change is one undoable command; typed values apply when the field is left.
 */

const WEIGHT_NAMES: Readonly<Record<number, string>> = {
  100: "Thin",
  200: "Extra light",
  300: "Light",
  400: "Regular",
  500: "Medium",
  600: "Semibold",
  700: "Bold",
  800: "Extra bold",
  900: "Black",
};

/** A number field that applies its value when it is left or Enter is pressed. */
function NumberField({
  label,
  value,
  min,
  max,
  step = 1,
  disabled = false,
  onCommit,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
  onCommit: (value: number) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState<string | null>(null);
  const commit = (text: string) => {
    setDraft(null);
    const parsed = Number(text);
    if (text.trim() === "" || !Number.isFinite(parsed)) return;
    const clamped = Math.min(max, Math.max(min, parsed));
    if (clamped !== value) onCommit(clamped);
  };
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="number"
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        value={draft ?? String(Math.round(value * 100) / 100)}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={(event) => commit(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit(event.currentTarget.value);
        }}
      />
    </div>
  );
}

/** Waits this long after the last change of a colour picker before applying it. */
const COLOUR_SETTLE_MS = 350;

function ColourField({
  label,
  value,
  disabled = false,
  onCommit,
}: {
  label: string;
  value: string;
  disabled?: boolean;
  onCommit: (value: string) => void;
}) {
  const id = useId();
  const { hex, alpha } = splitColour(value);
  const [draft, setDraft] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  // A picker sends many changes while it is dragged; one edit is made once it settles,
  // so undo steps back over the whole change. The alpha of the colour is kept.
  return (
    <div className="field field-inline">
      <input
        id={id}
        type="color"
        value={draft ?? hex}
        disabled={disabled}
        onChange={(event) => {
          const next = event.target.value;
          setDraft(next);
          if (timer.current !== null) clearTimeout(timer.current);
          timer.current = setTimeout(() => {
            timer.current = null;
            setDraft(null);
            if (next !== hex) onCommit(joinColour(next, alpha));
          }, COLOUR_SETTLE_MS);
        }}
      />
      <label htmlFor={id}>{label}</label>
    </div>
  );
}

function Toggle({
  label,
  checked,
  disabled = false,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  const id = useId();
  return (
    <div className="field field-inline">
      <input
        id={id}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onChange(event.target.checked)}
      />
      <label htmlFor={id}>{label}</label>
    </div>
  );
}

function Group({ legend, children }: { legend: string; children: ReactNode }) {
  return (
    <fieldset className="text-style-group">
      <legend>{legend}</legend>
      {children}
    </fieldset>
  );
}

function StyleControls({
  style,
  onChange,
}: {
  style: TextStyleV1;
  onChange: (change: Partial<TextStyleV1>) => void;
}) {
  const ids = { font: useId(), weight: useId(), align: useId() };
  const font = bundledFont(style.fontId) ?? bundledFont(DEFAULT_FONT_ID);
  const weights = Object.keys(WEIGHT_NAMES)
    .map(Number)
    .filter((weight) => font === undefined || clampWeight(font, weight) === weight);
  const outline = style.outline ?? { color: "#000000", widthPx: 4 };
  const shadow = style.shadow ?? {
    color: "rgba(0, 0, 0, 0.6)",
    offsetX: 0,
    offsetY: 4,
    blurPx: 12,
  };
  const box = style.box ?? { color: "rgba(0, 0, 0, 0.6)", paddingPx: 16, radiusPx: 12 };
  return (
    <>
      <Group legend="Font">
        <div className="field-row">
          <div className="field">
            <label htmlFor={ids.font}>Font</label>
            <select
              id={ids.font}
              value={font?.id ?? DEFAULT_FONT_ID}
              onChange={(event) => {
                const next = bundledFont(event.target.value);
                if (next === undefined) return;
                onChange({
                  fontId: next.id,
                  fontWeight: clampWeight(next, style.fontWeight),
                  italic: style.italic && next.italicFile !== null,
                });
              }}
            >
              {BUNDLED_FONTS.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
          </div>
          <NumberField
            label="Size (pixels)"
            value={style.fontSizePx}
            min={8}
            max={2_000}
            onCommit={(fontSizePx) => onChange({ fontSizePx })}
          />
        </div>
        <div className="field-row">
          <div className="field">
            <label htmlFor={ids.weight}>Weight</label>
            <select
              id={ids.weight}
              value={style.fontWeight}
              onChange={(event) => onChange({ fontWeight: Number(event.target.value) })}
            >
              {weights.map((weight) => (
                <option key={weight} value={weight}>
                  {WEIGHT_NAMES[weight]}
                </option>
              ))}
            </select>
          </div>
          <Toggle
            label={font?.italicFile === null ? "Italic (not in this font)" : "Italic"}
            checked={style.italic}
            disabled={font?.italicFile === null}
            onChange={(italic) => onChange({ italic })}
          />
        </div>
      </Group>
      <Group legend="Colour">
        <div className="field-row">
          <ColourField
            label="Text colour"
            value={style.color}
            onCommit={(color) => onChange({ color })}
          />
          <NumberField
            label="Opacity (%)"
            value={style.opacity * 100}
            min={0}
            max={100}
            step={5}
            onCommit={(value) => onChange({ opacity: value / 100 })}
          />
        </div>
      </Group>
      <Group legend="Outline">
        <Toggle
          label="Outline"
          checked={style.outline !== null}
          onChange={(on) => onChange({ outline: on ? outline : null })}
        />
        <div className="field-row">
          <ColourField
            label="Outline colour"
            value={outline.color}
            disabled={style.outline === null}
            onCommit={(color) => onChange({ outline: { ...outline, color } })}
          />
          <NumberField
            label="Outline width (pixels)"
            value={outline.widthPx}
            min={0}
            max={100}
            disabled={style.outline === null}
            onCommit={(widthPx) => onChange({ outline: { ...outline, widthPx } })}
          />
        </div>
      </Group>
      <Group legend="Shadow">
        <Toggle
          label="Shadow"
          checked={style.shadow !== null}
          onChange={(on) => onChange({ shadow: on ? shadow : null })}
        />
        <ColourField
          label="Shadow colour"
          value={shadow.color}
          disabled={style.shadow === null}
          onCommit={(color) => onChange({ shadow: { ...shadow, color } })}
        />
        <div className="field-row">
          <NumberField
            label="Across (pixels)"
            value={shadow.offsetX}
            min={-500}
            max={500}
            disabled={style.shadow === null}
            onCommit={(offsetX) => onChange({ shadow: { ...shadow, offsetX } })}
          />
          <NumberField
            label="Down (pixels)"
            value={shadow.offsetY}
            min={-500}
            max={500}
            disabled={style.shadow === null}
            onCommit={(offsetY) => onChange({ shadow: { ...shadow, offsetY } })}
          />
          <NumberField
            label="Blur (pixels)"
            value={shadow.blurPx}
            min={0}
            max={200}
            disabled={style.shadow === null}
            onCommit={(blurPx) => onChange({ shadow: { ...shadow, blurPx } })}
          />
        </div>
      </Group>
      <Group legend="Background box">
        <Toggle
          label="Background box"
          checked={style.box !== null}
          onChange={(on) => onChange({ box: on ? box : null })}
        />
        <ColourField
          label="Box colour"
          value={box.color}
          disabled={style.box === null}
          onCommit={(color) => onChange({ box: { ...box, color } })}
        />
        <div className="field-row">
          <NumberField
            label="Padding (pixels)"
            value={box.paddingPx}
            min={0}
            max={500}
            disabled={style.box === null}
            onCommit={(paddingPx) => onChange({ box: { ...box, paddingPx } })}
          />
          <NumberField
            label="Corner radius (pixels)"
            value={box.radiusPx}
            min={0}
            max={500}
            disabled={style.box === null}
            onCommit={(radiusPx) => onChange({ box: { ...box, radiusPx } })}
          />
        </div>
      </Group>
      <Group legend="Spacing">
        <div className="field-row">
          <div className="field">
            <label htmlFor={ids.align}>Alignment</label>
            <select
              id={ids.align}
              value={style.align}
              onChange={(event) => onChange({ align: event.target.value as TextStyleV1["align"] })}
            >
              <option value="left">Left</option>
              <option value="center">Centre</option>
              <option value="right">Right</option>
            </select>
          </div>
          <NumberField
            label="Line spacing"
            value={style.lineHeight}
            min={0.5}
            max={4}
            step={0.1}
            onCommit={(lineHeight) => onChange({ lineHeight })}
          />
          <NumberField
            label="Letter spacing (pixels)"
            value={style.letterSpacingPx}
            min={-50}
            max={200}
            onCommit={(letterSpacingPx) => onChange({ letterSpacingPx })}
          />
        </div>
      </Group>
    </>
  );
}

function Presets({
  variant,
  target,
  style,
  animation,
}: {
  variant: TimelineVariantV1;
  target: TextOverlayRef;
  style: TextStyleV1;
  animation: CustomTitlePreset["animation"];
}) {
  const { store } = useEditor();
  const [saved, setSaved] = useState(() => customPresets(browserStorage()));
  const [name, setName] = useState("");
  const nameId = useId();
  const [message, setMessage] = useState("");
  return (
    <div className="panel-card">
      <h4>Title presets</h4>
      <ul className="title-presets" aria-label="Title presets">
        {TITLE_PRESETS.map((preset) => (
          <li key={preset.id}>
            <button
              type="button"
              onClick={() =>
                void store.dispatchCommand({
                  type: "apply_title_preset",
                  variantId: variant.id,
                  trackId: target.trackId,
                  clipId: target.clipId,
                  presetId: preset.id,
                })
              }
            >
              {preset.name}
            </button>
          </li>
        ))}
      </ul>
      <h5>Your presets</h5>
      {saved.length === 0 ? (
        <p className="hint">Save a look you like to use it again in any project.</p>
      ) : (
        <ul className="custom-presets" aria-label="Your presets">
          {saved.map((preset) => (
            <li key={preset.id}>
              <button
                type="button"
                onClick={() =>
                  void store.dispatchCommand({
                    type: "style_text_overlays",
                    variantId: variant.id,
                    targets: [target],
                    textStyle: preset.textStyle,
                    animation: preset.animation,
                  })
                }
              >
                {preset.name}
              </button>
              <button
                type="button"
                className="link-button"
                aria-label={`Delete preset ${preset.name}`}
                onClick={() => {
                  setSaved(deletePreset(browserStorage(), preset.id));
                  setMessage(`Deleted ${preset.name}.`);
                }}
              >
                Delete
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        className="input-with-button"
        aria-label="Save as a preset"
        onSubmit={(event) => {
          event.preventDefault();
          const trimmed = name.trim();
          if (trimmed === "") return;
          setSaved(
            savePreset(browserStorage(), {
              id: store.newId().slice(0, 64),
              name: trimmed,
              textStyle: style,
              animation,
            }),
          );
          setName("");
          setMessage(`Saved ${trimmed}. It is available in every project.`);
        }}
      >
        <label htmlFor={nameId} className="visually-hidden">
          Preset name
        </label>
        <input
          id={nameId}
          value={name}
          maxLength={60}
          placeholder="Preset name"
          onChange={(event) => setName(event.target.value)}
        />
        <button type="submit" disabled={name.trim() === ""}>
          Save this look
        </button>
      </form>
      <p role="status" aria-live="polite" className="hint">
        {message}
      </p>
    </div>
  );
}

function CopyStyle({
  variant,
  source,
  style,
}: {
  variant: TimelineVariantV1;
  source: TextOverlayRef;
  style: TextStyleV1;
}) {
  const { store } = useEditor();
  const others = textOverlaysOf(variant).filter(
    (item) => item.ref.trackId !== source.trackId || item.ref.clipId !== source.clipId,
  );
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  if (others.length === 0) return null;
  const key = (ref: TextOverlayRef) => `${ref.trackId}\u0000${ref.clipId}`;
  const targets = others.filter((item) => chosen.has(key(item.ref))).map((item) => item.ref);
  return (
    <div className="panel-card">
      <fieldset className="copy-style">
        <legend>Copy this style to other text</legend>
        {others.map((item) => {
          const id = key(item.ref);
          return (
            <Toggle
              key={id}
              label={`“${item.text.length > 30 ? `${item.text.slice(0, 30)}…` : item.text}” at ${formatTimecode(item.clip.timelineStartUs)}`}
              checked={chosen.has(id)}
              onChange={(on) => {
                const next = new Set(chosen);
                if (on) next.add(id);
                else next.delete(id);
                setChosen(next);
              }}
            />
          );
        })}
      </fieldset>
      <div className="actions">
        <button
          type="button"
          onClick={() => setChosen(new Set(others.map((item) => key(item.ref))))}
        >
          Choose all
        </button>
        <button
          type="button"
          disabled={targets.length === 0}
          onClick={() => {
            void store
              .dispatchCommand({
                type: "style_text_overlays",
                variantId: variant.id,
                targets,
                textStyle: style,
              })
              .then((applied) => {
                if (applied) setChosen(new Set());
              });
          }}
        >
          Copy style to {targets.length === 1 ? "1 text" : `${String(targets.length)} texts`}
        </button>
      </div>
    </div>
  );
}

function TextEditor({ variant, target }: { variant: TimelineVariantV1; target: TextOverlayRef }) {
  const { store } = useEditor();
  const textId = useId();
  const clip = variant.tracks
    .find((track) => track.id === target.trackId)
    ?.clips.find((item) => item.id === target.clipId);
  const [draft, setDraft] = useState<string | null>(null);
  const content = clip?.generatedContent;
  const style = clip === undefined ? null : textStyleOf(clip);
  if (clip === undefined || content?.type !== "text" || style === null) return null;
  const update = (text: string, textStyle: TextStyleV1) =>
    void store.dispatchCommand({
      type: "update_text",
      variantId: variant.id,
      trackId: target.trackId,
      clipId: target.clipId,
      text,
      textStyle,
    });
  const commitText = (text: string) => {
    setDraft(null);
    if (text !== content.text) update(text, style);
  };
  return (
    <>
      <div className="panel-card">
        <div className="field">
          <label htmlFor={textId}>Text</label>
          <textarea
            id={textId}
            rows={3}
            maxLength={5_000}
            value={draft ?? content.text}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={(event) => commitText(event.target.value)}
            onKeyDown={(event) => {
              // Enter makes a new line; Ctrl or ⌘ with Enter applies the text.
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                commitText(event.currentTarget.value);
              }
              // Typing must not run the editor's single-key shortcuts.
              event.stopPropagation();
            }}
          />
        </div>
        <p className="hint">
          Text applies when you leave the field, or with Ctrl+Enter. Enter starts a new line.
        </p>
        <StyleControls
          style={style}
          onChange={(change) => update(content.text, { ...style, ...change })}
        />
      </div>
      <Presets variant={variant} target={target} style={style} animation={clip.animation ?? null} />
      <CopyStyle variant={variant} source={target} style={style} />
    </>
  );
}

export function TextPanel() {
  const { registry, commandContext } = useEditor();
  const snapshot = useEditorState((state) => state.project.snapshot);
  const selection = useEditorState((state) => state.selection.clips);
  const variant = activeVariant(snapshot);
  if (variant === undefined) return null;
  const ref = selection.length === 1 ? selection[0] : undefined;
  const clip =
    ref === undefined
      ? undefined
      : variant.tracks
          .find((track) => track.id === ref.trackId)
          ?.clips.find((item) => item.id === ref.clipId);
  const isText = clip?.generatedContent?.type === "text";
  return (
    <section aria-labelledby="text-heading" className="text-panel">
      <h3 id="text-heading">Text</h3>
      <div className="actions">
        <button
          type="button"
          className="button-large"
          onClick={() => void registry.execute(TIMELINE_COMMAND_IDS.addText, commandContext)}
        >
          Add text at playhead
        </button>
      </div>
      {ref !== undefined && isText ? (
        <TextEditor key={`${ref.trackId}:${ref.clipId}`} variant={variant} target={ref} />
      ) : (
        <p className="hint" data-testid="text-selection-hint">
          Select text on the timeline to edit it, or add new text at the playhead (shortcut T). New
          text lasts 3 seconds on a graphics track above the video.
        </p>
      )}
    </section>
  );
}
