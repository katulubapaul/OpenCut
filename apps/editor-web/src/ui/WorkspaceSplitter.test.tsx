// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  clampTimelinePct,
  DEFAULT_TIMELINE_PCT,
  MAX_TIMELINE_PCT,
  MIN_TIMELINE_PCT,
  TIMELINE_HEIGHT_KEY,
  useTimelineHeight,
  WorkspaceSplitter,
} from "./WorkspaceSplitter.js";

function Harness() {
  const [pct, setPct] = useTimelineHeight();
  return <WorkspaceSplitter pct={pct} onChange={setPct} />;
}

beforeEach(() => window.localStorage.clear());
afterEach(() => cleanup());

describe("timeline height divider", () => {
  it("keeps the height within limits", () => {
    expect(clampTimelinePct(5)).toBe(MIN_TIMELINE_PCT);
    expect(clampTimelinePct(99)).toBe(MAX_TIMELINE_PCT);
    expect(clampTimelinePct(Number.NaN)).toBe(DEFAULT_TIMELINE_PCT);
  });

  it("resizes by keyboard, resets, and remembers the size", () => {
    render(<Harness />);
    const divider = screen.getByRole("separator", { name: "Timeline height" });
    expect(divider.getAttribute("aria-valuenow")).toBe(String(DEFAULT_TIMELINE_PCT));
    fireEvent.keyDown(divider, { key: "ArrowDown" });
    expect(divider.getAttribute("aria-valuenow")).toBe(String(DEFAULT_TIMELINE_PCT - 2));
    fireEvent.keyDown(divider, { key: "ArrowDown", shiftKey: true });
    expect(divider.getAttribute("aria-valuenow")).toBe(String(DEFAULT_TIMELINE_PCT - 12));
    fireEvent.keyDown(divider, { key: "Home" });
    expect(divider.getAttribute("aria-valuenow")).toBe(String(MIN_TIMELINE_PCT));
    expect(window.localStorage.getItem(TIMELINE_HEIGHT_KEY)).toBe(String(MIN_TIMELINE_PCT));
    fireEvent.keyDown(divider, { key: "Enter" });
    expect(divider.getAttribute("aria-valuenow")).toBe(String(DEFAULT_TIMELINE_PCT));

    window.localStorage.setItem(TIMELINE_HEIGHT_KEY, "50");
    cleanup();
    render(<Harness />);
    expect(screen.getByRole("separator").getAttribute("aria-valuenow")).toBe("50");
  });
});
