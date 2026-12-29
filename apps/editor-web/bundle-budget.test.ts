import { describe, expect, it } from "vitest";

import { budgetProblems, type BundleBudget } from "./bundle-budget.js";

const budget: BundleBudget = { entryKb: 10, lazyChunkKb: 5, totalKb: 12, cssKb: 2 };
const file = (fileName: string, kb: number, isEntry = false) => ({
  fileName,
  isEntry,
  gzipBytes: kb * 1024,
});

describe("bundle budget", () => {
  it("accepts a build within every limit", () => {
    expect(
      budgetProblems(
        [file("index.js", 10, true), file("Editor.js", 2), file("index.css", 2)],
        budget,
      ),
    ).toEqual([]);
  });

  it("names each file over its limit and the total", () => {
    expect(
      budgetProblems(
        [file("index.js", 11, true), file("Editor.js", 6), file("index.css", 3)],
        budget,
      ),
    ).toEqual([
      "index.js is 11.0 kB compressed, over the 10 kB limit for the first script.",
      "Editor.js is 6.0 kB compressed, over the 5 kB limit for a script loaded later.",
      "All scripts together are 17.0 kB compressed, over the 12 kB limit.",
      "The styles are 3.0 kB compressed, over the 2 kB limit.",
    ]);
  });
});
