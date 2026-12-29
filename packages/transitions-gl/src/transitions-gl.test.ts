import { describe, expect, it } from "vitest";

import { buildFragmentShader, frand, frandTable, XFADE_SHADERS } from "./index.js";

describe("xfade shaders", () => {
  it("has one shader for each FFmpeg 7 xfade transition OpenCut offers", () => {
    expect(Object.keys(XFADE_SHADERS)).toHaveLength(58);
    for (const name of Object.keys(XFADE_SHADERS)) {
      const source = buildFragmentShader(name) ?? "";
      expect(source.startsWith("#version 300 es"), name).toBe(true);
      expect(source).toContain("vec4 xf(int x, int y) {");
    }
    expect(buildFragmentShader("custom")).toBeNull();
  });
});

describe("frand", () => {
  it("reproduces FFmpeg's 32-bit values", () => {
    // sinf(0) * k = 0.
    expect(frand(0, 0)).toBe(0);
    // Every value is a fraction, and the table is laid out row by row.
    const table = frandTable(7, 3);
    expect(table).toHaveLength(21);
    for (const value of table) {
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
    expect(table[2 * 7 + 5]).toBe(frand(5, 2));
    // A value computed by hand in 32-bit floats:
    // 1 * 12.9898f = 12.9898; sinf = 0.3528...; * 43758.545f; fractional part.
    const r = Math.fround(Math.fround(Math.sin(Math.fround(12.9898))) * Math.fround(43758.545));
    expect(frand(1, 0)).toBe(Math.fround(r - Math.floor(r)));
  });
});
