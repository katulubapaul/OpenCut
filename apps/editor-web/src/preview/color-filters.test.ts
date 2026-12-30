// @vitest-environment jsdom
import { colorMatrix } from "@opencut/contracts";
import { describe, expect, it } from "vitest";

import { createColorFilters } from "./preview-environment.js";

describe("preview colour filters", () => {
  it("makes one sRGB feColorMatrix per distinct matrix and reuses it", () => {
    const filters = createColorFilters(window);
    const warm = colorMatrix({ brightness: 10, contrast: 0, saturation: 0, temperature: 50 });
    const first = filters(warm);
    expect(first).toBe("url(#opencut-color-0)");
    expect(filters(warm)).toBe(first);
    expect(
      filters(colorMatrix({ brightness: 0, contrast: 20, saturation: 0, temperature: 0 })),
    ).toBe("url(#opencut-color-1)");
    const filter = document.getElementById("opencut-color-0");
    expect(filter?.getAttribute("color-interpolation-filters")).toBe("sRGB");
    const values = filter?.firstElementChild?.getAttribute("values")?.split(" ").map(Number);
    // Red row: r, g, b, alpha (0), offset.
    expect(values?.slice(0, 5)).toEqual([
      ...warm[0].slice(0, 3).map((value) => Number(value.toFixed(5))),
      0,
      Number(warm[0][3].toFixed(5)),
    ]);
    expect(values?.slice(15)).toEqual([0, 0, 0, 1, 0]);
  });
});
