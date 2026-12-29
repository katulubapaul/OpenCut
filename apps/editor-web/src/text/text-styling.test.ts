import { BASE_TEXT_STYLE } from "@opencut/timeline-core";
import { describe, expect, it } from "vitest";

import {
  customPresets,
  deletePreset,
  joinColour,
  savePreset,
  splitColour,
} from "./text-styling.js";

function memory() {
  const items = new Map<string, string>();
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  };
}

describe("text styling helpers", () => {
  it("splits CSS colours for colour inputs and joins them back, keeping alpha", () => {
    expect(splitColour("#FFAA00")).toEqual({ hex: "#ffaa00", alpha: 1 });
    expect(splitColour("#fa0")).toEqual({ hex: "#ffaa00", alpha: 1 });
    expect(splitColour("rgba(0, 0, 0, 0.6)")).toEqual({ hex: "#000000", alpha: 0.6 });
    expect(splitColour("rgb(255, 16, 1)")).toEqual({ hex: "#ff1001", alpha: 1 });
    expect(splitColour("tomato")).toEqual({ hex: "#ffffff", alpha: 1 });
    expect(joinColour("#00ff00", 0.6)).toBe("rgba(0, 255, 0, 0.6)");
    expect(joinColour("#00FF00", 1)).toBe("#00ff00");
  });

  it("saves presets newest first, replaces one with the same name, and skips broken ones", () => {
    const storage = memory();
    const preset = (id: string, name: string) => ({
      id,
      name,
      textStyle: BASE_TEXT_STYLE,
      animation: null,
    });
    savePreset(storage, preset("a", "Lower third"));
    savePreset(storage, preset("b", "Quote"));
    savePreset(storage, preset("c", "  lower THIRD "));
    expect(customPresets(storage).map((item) => [item.id, item.name])).toEqual([
      ["c", "lower THIRD"],
      ["b", "Quote"],
    ]);
    expect(deletePreset(storage, "b").map((item) => item.id)).toEqual(["c"]);
    storage.items.set(
      "opencut.customTitlePresets",
      JSON.stringify([preset("d", "Fine"), { id: "e", name: "Bad", textStyle: {} }, 7]),
    );
    expect(customPresets(storage).map((item) => item.id)).toEqual(["d"]);
    storage.items.set("opencut.customTitlePresets", "not json");
    expect(customPresets(storage)).toEqual([]);
  });
});
