import { describe, expect, it } from "vitest";

import {
  annotationBox,
  annotationProgress,
  ARROW_DRAW_US,
  CLICK_RIPPLE_US,
  keyCaps,
  KEYS_POP_US,
  shortcutFromKeyboard,
} from "./annotations.js";

describe("annotations", () => {
  it("draws an arrow from its tail in 0.3 s, easing out; other shapes appear at once", () => {
    expect(annotationProgress("arrow", 0)).toBe(0);
    expect(annotationProgress("arrow", ARROW_DRAW_US / 2)).toBe(0.875);
    expect(annotationProgress("arrow", ARROW_DRAW_US)).toBe(1);
    expect(annotationProgress("arrow", 10 * ARROW_DRAW_US)).toBe(1);
    expect(annotationProgress("box", 0)).toBe(1);
  });

  it("fills the rectangle between its two points, whichever way they were dragged", () => {
    expect(annotationBox({ x1: 0.6, y1: 0.4, x2: 0.2, y2: 0.1 })).toEqual({
      x: 0.2,
      y: 0.1,
      width: 0.39999999999999997,
      height: 0.30000000000000004,
    });
  });

  it("pops key caps in and spreads a click's ripple, easing out", () => {
    expect(annotationProgress("keys", 0)).toBe(0);
    expect(annotationProgress("keys", KEYS_POP_US)).toBe(1);
    expect(annotationProgress("click", CLICK_RIPPLE_US / 2)).toBe(0.875);
    expect(annotationProgress("click", 2 * CLICK_RIPPLE_US)).toBe(1);
  });

  it("splits a shortcut into its keys, with + as a key of its own", () => {
    expect(keyCaps("Ctrl+Shift+P")).toEqual(["Ctrl", "Shift", "P"]);
    expect(keyCaps("  Ctrl + Shift + Page Up ")).toEqual(["Ctrl", "Shift", "Page Up"]);
    expect(keyCaps("Ctrl++")).toEqual(["Ctrl", "+"]);
    expect(keyCaps("Ctrl + +")).toEqual(["Ctrl", "+"]);
    expect(keyCaps("+")).toEqual(["+"]);
    expect(keyCaps("F5")).toEqual(["F5"]);
    expect(keyCaps("  ")).toEqual([]);
  });

  it("names a pressed shortcut as Windows or macOS show it", () => {
    const press = (
      key: string,
      mods: Partial<Record<"ctrlKey" | "altKey" | "shiftKey" | "metaKey", boolean>> = {},
    ) => ({
      key,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      metaKey: false,
      ...mods,
    });
    expect(shortcutFromKeyboard(press("p", { ctrlKey: true, shiftKey: true }), false)).toBe(
      "Ctrl + Shift + P",
    );
    expect(shortcutFromKeyboard(press("c", { metaKey: true, altKey: true }), true)).toBe(
      "Option + Cmd + C",
    );
    expect(shortcutFromKeyboard(press("ArrowUp", { altKey: true }), false)).toBe("Alt + ↑");
    expect(shortcutFromKeyboard(press(" "), false)).toBe("Space");
    expect(shortcutFromKeyboard(press("F5"), false)).toBe("F5");
    expect(shortcutFromKeyboard(press("Shift", { shiftKey: true }), false)).toBeNull();
  });
});
