import { describe, expect, it } from "vitest";

import { WaveformPeakAccumulator } from "./waveform.js";

describe("WaveformPeakAccumulator", () => {
  it("joins samples split across chunk boundaries and keeps a final partial pixel", () => {
    const samples = Int16Array.from([1, -2, 3, -4, 5]);
    const bytes = new Uint8Array(samples.buffer);
    const accumulator = new WaveformPeakAccumulator(2);

    // Odd-sized chunks split samples between their low and high bytes.
    accumulator.push(bytes.subarray(0, 3));
    accumulator.push(bytes.subarray(3, 7));
    accumulator.push(bytes.subarray(7));

    expect(accumulator.finish(8_000)).toEqual({
      version: 2,
      channels: 1,
      sample_rate: 8_000,
      samples_per_pixel: 2,
      bits: 16,
      length: 3,
      data: [-2, 1, -4, 3, 5, 5],
    });
  });

  it("rejects a non-positive pixel size", () => {
    expect(() => new WaveformPeakAccumulator(0)).toThrow(RangeError);
  });
});
