import { describe, expect, it } from "vitest";

import { levellingGain, toDb } from "./levelling.js";

describe("loudness levelling", () => {
  it("raises a quiet clip and lowers a loud one to -16 LUFS", () => {
    // -22 LUFS needs +6 dB: about 200%.
    expect(levellingGain({ integratedLufs: -22, truePeakDb: -12 })).toEqual({
      gain: 2,
      limitedBy: "target",
    });
    // -10 LUFS needs -6 dB: about 50%.
    expect(levellingGain({ integratedLufs: -10, truePeakDb: -1 })).toEqual({
      gain: 0.5,
      limitedBy: "target",
    });
  });

  it("stops before the loudest peak would distort, and at 400%", () => {
    // +6 dB would push a -3 dB peak to +3 dB; it stops at -1 dB (+2 dB, about 126%).
    expect(levellingGain({ integratedLufs: -22, truePeakDb: -3 })).toEqual({
      gain: 1.26,
      limitedBy: "peaks",
    });
    expect(levellingGain({ integratedLufs: -40, truePeakDb: -30 })).toEqual({
      gain: 4,
      limitedBy: "maximum",
    });
    expect(levellingGain({ integratedLufs: null, truePeakDb: null })).toBeNull();
    expect(toDb(2)).toBeCloseTo(6.02);
  });
});
