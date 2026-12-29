import { useEffect, useState, type KeyboardEvent, type PointerEvent } from "react";

/*
 * The divider between the Preview and the Timeline. Dragging it, or using the arrow keys
 * while it has focus, changes how much height the Timeline takes, so the Creator can give
 * the picture more room. The choice is remembered (WAI-ARIA window splitter pattern).
 */

export const TIMELINE_HEIGHT_KEY = "opencut.timelineHeightPct";
export const MIN_TIMELINE_PCT = 18;
export const MAX_TIMELINE_PCT = 65;
export const DEFAULT_TIMELINE_PCT = 30;

export function clampTimelinePct(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_TIMELINE_PCT;
  return Math.round(Math.min(MAX_TIMELINE_PCT, Math.max(MIN_TIMELINE_PCT, value)));
}

function readSaved(): number {
  try {
    const saved = Number(window.localStorage.getItem(TIMELINE_HEIGHT_KEY));
    return saved > 0 ? clampTimelinePct(saved) : DEFAULT_TIMELINE_PCT;
  } catch {
    return DEFAULT_TIMELINE_PCT;
  }
}

export function useTimelineHeight(): [number, (pct: number) => void] {
  const [pct, setPct] = useState(readSaved);
  useEffect(() => {
    try {
      window.localStorage.setItem(TIMELINE_HEIGHT_KEY, String(pct));
    } catch {
      // The size still applies to this window.
    }
  }, [pct]);
  return [pct, (next) => setPct(clampTimelinePct(next))];
}

export function WorkspaceSplitter({
  pct,
  onChange,
}: {
  pct: number;
  onChange: (pct: number) => void;
}) {
  function fromPointer(event: PointerEvent<HTMLDivElement>): void {
    const workspace = event.currentTarget.parentElement;
    if (workspace === null) return;
    const rect = workspace.getBoundingClientRect();
    if (rect.height <= 0) return;
    onChange(((rect.bottom - event.clientY) / rect.height) * 100);
  }

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const step = event.shiftKey ? 10 : 2;
    const next =
      event.key === "ArrowUp"
        ? pct + step
        : event.key === "ArrowDown"
          ? pct - step
          : event.key === "Home"
            ? MIN_TIMELINE_PCT
            : event.key === "End"
              ? MAX_TIMELINE_PCT
              : event.key === "Enter"
                ? DEFAULT_TIMELINE_PCT
                : null;
    if (next === null) return;
    event.preventDefault();
    // Keep the editor's own arrow-key shortcuts (playhead) from also running.
    event.stopPropagation();
    onChange(next);
  }

  return (
    <div
      className="workspace-splitter"
      role="separator"
      tabIndex={0}
      aria-orientation="horizontal"
      aria-label="Timeline height"
      aria-valuemin={MIN_TIMELINE_PCT}
      aria-valuemax={MAX_TIMELINE_PCT}
      aria-valuenow={pct}
      aria-valuetext={`Timeline uses ${String(pct)}% of the height`}
      title="Drag to resize the preview and timeline. Double-click to reset."
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture?.(event.pointerId);
        event.preventDefault();
      }}
      onPointerMove={(event) => {
        if (event.currentTarget.hasPointerCapture?.(event.pointerId) === true) fromPointer(event);
      }}
      onDoubleClick={() => onChange(DEFAULT_TIMELINE_PCT)}
      onKeyDown={onKeyDown}
    />
  );
}
