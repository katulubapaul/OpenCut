import { describe, expect, it } from "vitest";

import { mapThroughRemovals, mergeRemoved } from "./rebase.js";

describe("removal time mapping", () => {
  it("shifts times past removed ranges and collapses times inside them", () => {
    const removed = [
      { startUs: 10, endUs: 20 },
      { startUs: 30, endUs: 35 },
    ];
    expect(
      [0, 10, 15, 20, 25, 30, 33, 35, 40].map((time) => mapThroughRemovals(removed, time)),
    ).toEqual([0, 10, 10, 10, 15, 20, 20, 20, 25]);
    expect(mapThroughRemovals([], 7)).toBe(7);
  });

  it("merges overlapping and touching ranges and keeps them sorted", () => {
    expect(mergeRemoved([{ startUs: 30, endUs: 40 }], { startUs: 10, endUs: 20 })).toEqual([
      { startUs: 10, endUs: 20 },
      { startUs: 30, endUs: 40 },
    ]);
    expect(
      mergeRemoved(
        [
          { startUs: 10, endUs: 20 },
          { startUs: 30, endUs: 40 },
        ],
        { startUs: 20, endUs: 30 },
      ),
    ).toEqual([{ startUs: 10, endUs: 40 }]);
    expect(mergeRemoved([{ startUs: 10, endUs: 20 }], { startUs: 15, endUs: 25 })).toEqual([
      { startUs: 10, endUs: 25 },
    ]);
  });

  it("maps a removal that overlaps one already applied to the part still on the timeline", () => {
    // Plan time 10-20 removed; a second removal 15-25 now covers current time 10-15.
    const removed = mergeRemoved([], { startUs: 10, endUs: 20 });
    expect([mapThroughRemovals(removed, 15), mapThroughRemovals(removed, 25)]).toEqual([10, 15]);
  });
});
