import { useEffect, useId, useRef, useState } from "react";

import { joinColour, splitColour } from "../text/text-styling.js";

/* Form fields shared by the inspector tabs: each change is applied as one edit. */

/** A number field that applies its value when it is left or Enter is pressed. */
export function NumberField({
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

export function ColourField({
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

export function Toggle({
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

/** Waits this long after the last key press on a slider before applying it. */
const SLIDER_SETTLE_MS = 400;

/**
 * A slider that makes one edit per change: when it is let go, when it loses focus, or once
 * arrow-key presses have paused, so holding a key does not make an edit per step. The
 * value is shown beside it.
 */
export function SettledSlider({
  label,
  value,
  min,
  max,
  disabled = false,
  format = String,
  onCommit,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  disabled?: boolean;
  format?: (value: number) => string;
  onCommit: (value: number) => void;
}) {
  const id = useId();
  const [draft, setDraft] = useState<number | null>(null);
  const draftRef = useRef<number | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const valueRef = useRef(value);
  valueRef.current = value;
  const commitRef = useRef(onCommit);
  commitRef.current = onCommit;
  const commit = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    const next = draftRef.current;
    draftRef.current = null;
    setDraft(null);
    if (next !== null && next !== valueRef.current) commitRef.current(next);
  };
  useEffect(
    () => () => {
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );
  const shown = draft ?? value;
  return (
    <div className="field audio-volume">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        type="range"
        min={min}
        max={max}
        step={1}
        value={shown}
        disabled={disabled}
        aria-valuetext={format(shown)}
        onChange={(event) => {
          draftRef.current = Number(event.target.value);
          setDraft(draftRef.current);
        }}
        onPointerUp={commit}
        onBlur={commit}
        onKeyUp={() => {
          if (timer.current !== null) clearTimeout(timer.current);
          timer.current = setTimeout(commit, SLIDER_SETTLE_MS);
        }}
      />
      <output htmlFor={id} aria-hidden="true">
        {format(shown)}
      </output>
    </div>
  );
}
