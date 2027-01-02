import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { createTesseractReader } from "./privacy-scan-service.js";
import { textPicture } from "./test-pictures.js";

describe("reading text with Tesseract", () => {
  it("reads words with their boxes, and a file it cannot read fails only that read", async () => {
    const root = await mkdtemp(join(tmpdir(), "opencut-ocr-"));
    const picture = join(root, "line.png");
    await textPicture(picture, { width: 800, height: 120 }, "#ffffff", [
      { text: "Halves and quarters", x: 40, y: 36, size: 48, color: "#000000" },
    ]);
    const reader = await createTesseractReader();
    try {
      const lines = await reader.read(picture);
      expect(lines.flatMap((line) => line.words.map((word) => word.text))).toEqual([
        "Halves",
        "and",
        "quarters",
      ]);
      const first = lines[0]!.words[0]!;
      expect(first.x0).toBeGreaterThanOrEqual(38);
      expect(first.x0).toBeLessThan(46);
      // Before, this threw from Tesseract's worker and stopped the process.
      const broken = join(root, "broken.png");
      await writeFile(broken, "not a picture");
      await expect(reader.read(broken)).rejects.toBeDefined();
      expect((await reader.read(picture)).length).toBe(1);
    } finally {
      await reader.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 60_000);
});
