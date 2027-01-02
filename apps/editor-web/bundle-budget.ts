import { gzipSync } from "node:zlib";

import type { Plugin } from "vite";

/*
 * Size limits for the built editor, checked on every `vite build`. A build that goes over
 * fails, so a change that slows down opening OpenCut is noticed when it is made. Sizes
 * are gzip-compressed bytes, roughly what a browser parses after reading the files.
 *
 * When a limit is reached on purpose, raise it here in the same change and say why.
 */
export interface BundleBudget {
  /** The script the page loads first: everything needed to show the project list. */
  readonly entryKb: number;
  /** Each script loaded later, such as the editor itself. */
  readonly lazyChunkKb: number;
  /** All scripts together. */
  readonly totalKb: number;
  readonly cssKb: number;
}

export const EDITOR_BUNDLE_BUDGET: BundleBudget = {
  // 132 from 130 for the privacy scan: the service client's request and answer checks
  // (0.3 kB over); finding and placing blurs load only when used.
  entryKb: 132,
  lazyChunkKb: 80,
  // 205 from 200 for code callouts: their syntax colouring (packages/contracts/src/code.ts,
  // 3.3 kB compressed) is drawn by the Preview, so it ships with the editor.
  // 210 from 205 for green screen: its panel, colour picking and the Preview's key
  // filters (2.3 kB compressed).
  // 215 from 210 for the brand kit: its tab and the code that applies it (3.7 kB
  // compressed; applying is loaded only when used).
  // 220 from 215 for lesson cards: the Preview draws them, and their panel (2.3 kB
  // compressed; placing them loads only when used).
  totalKb: 220,
  cssKb: 12,
};

export interface BuiltFile {
  readonly fileName: string;
  /** True for the script the page loads first. */
  readonly isEntry: boolean;
  readonly gzipBytes: number;
}

const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)} kB`;

/** Plain-language problems with a build, empty when it is within the budget. */
export function budgetProblems(files: readonly BuiltFile[], budget: BundleBudget): string[] {
  const problems: string[] = [];
  const scripts = files.filter((file) => file.fileName.endsWith(".js"));
  for (const file of scripts) {
    const limitKb = file.isEntry ? budget.entryKb : budget.lazyChunkKb;
    if (file.gzipBytes > limitKb * 1024) {
      problems.push(
        `${file.fileName} is ${kb(file.gzipBytes)} compressed, over the ${String(limitKb)} kB limit for ${file.isEntry ? "the first script" : "a script loaded later"}.`,
      );
    }
  }
  const total = scripts.reduce((sum, file) => sum + file.gzipBytes, 0);
  if (total > budget.totalKb * 1024) {
    problems.push(
      `All scripts together are ${kb(total)} compressed, over the ${String(budget.totalKb)} kB limit.`,
    );
  }
  const css = files
    .filter((file) => file.fileName.endsWith(".css"))
    .reduce((sum, file) => sum + file.gzipBytes, 0);
  if (css > budget.cssKb * 1024) {
    problems.push(
      `The styles are ${kb(css)} compressed, over the ${String(budget.cssKb)} kB limit.`,
    );
  }
  return problems;
}

/** Fails `vite build` when the output is over the budget. */
export function bundleBudget(budget: BundleBudget = EDITOR_BUNDLE_BUDGET): Plugin {
  return {
    name: "opencut-bundle-budget",
    apply: "build",
    generateBundle(_options, bundle) {
      const files: BuiltFile[] = Object.values(bundle).map((item) => ({
        fileName: item.fileName,
        isEntry: item.type === "chunk" && item.isEntry,
        gzipBytes: gzipSync(item.type === "chunk" ? item.code : item.source).byteLength,
      }));
      const problems = budgetProblems(files, budget);
      if (problems.length > 0) {
        this.error(
          `The editor is over its size budget (apps/editor-web/bundle-budget.ts):\n- ${problems.join("\n- ")}`,
        );
      }
    },
  };
}
