import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createMediaProcessAdapters } from "./adapters.js";
import { resolveMediaExecutable } from "./executables.js";
import { trackSubjectWithFfmpeg, trackTemplate, type GrayFrames } from "./subject-tracking.js";
import { createTestWorkspace, type TestWorkspace } from "./testing/workspace.js";

/** Frames of a dark picture with a textured bright square at the given centers. */
function frames(
  centers: readonly ({ x: number; y: number } | null)[],
  width = 80,
  height = 45,
): GrayFrames {
  return {
    width,
    height,
    frames: centers.map((center) => {
      const frame = new Uint8Array(width * height).fill(20);
      if (center !== null) {
        for (let y = center.y - 5; y <= center.y + 5; y += 1) {
          for (let x = center.x - 5; x <= center.x + 5; x += 1) {
            if (x >= 0 && y >= 0 && x < width && y < height) {
              frame[y * width + x] = 150 + (((x - center.x) * 7 + (y - center.y) * 11) % 100);
            }
          }
        }
      }
      return frame;
    }),
  };
}

describe("template tracking", () => {
  it("follows a moving subject forward and backward from the designated frame", () => {
    const path = [10, 14, 18, 22, 26, 30].map((x) => ({ x, y: 20 }));
    const result = trackTemplate(frames(path), { frame: 2, x: 18, y: 20 });
    expect(result).toEqual(path);
  });

  it("reports loss while the subject is hidden and finds it again", () => {
    const result = trackTemplate(
      frames([{ x: 20, y: 20 }, { x: 24, y: 20 }, null, null, { x: 36, y: 22 }, { x: 40, y: 22 }]),
      { frame: 0, x: 20, y: 20 },
    );
    expect(result).toEqual([
      { x: 20, y: 20 },
      { x: 24, y: 20 },
      null,
      null,
      { x: 36, y: 22 },
      { x: 40, y: 22 },
    ]);
  });

  it("reports loss when the subject jumps farther than it can search", () => {
    const result = trackTemplate(
      frames([
        { x: 10, y: 20 },
        { x: 70, y: 20 },
      ]),
      { frame: 0, x: 10, y: 20 },
      { searchRadius: 4 },
    );
    expect(result[1]).toBeNull();
  });
});

const ffmpegAvailable = await resolveMediaExecutable("ffmpeg").then(
  () => true,
  () => false,
);

describe.skipIf(!ffmpegAvailable)("tracking with real FFmpeg", () => {
  let ws: TestWorkspace;

  beforeEach(async () => {
    ws = await createTestWorkspace();
  });

  afterEach(async () => {
    await ws.cleanup();
  });

  it("follows a box across a video, flags when it disappears, and removes its frame file", async () => {
    const ffmpeg = await resolveMediaExecutable("ffmpeg");
    const input = join(ws.mediaRoot, "moving box.mkv");
    // 320x180, 4 s: a textured box moves right at 50 px/s and disappears after 3 s.
    await promisify(execFile)(ffmpeg, [
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=0x202020:s=320x180:d=4:r=8",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=s=40x40:d=4:r=8",
      "-filter_complex",
      "[0][1]overlay=x='40+50*t':y=70:enable='lt(t,3)'",
      "-c:v",
      "ffv1",
      input,
    ]);
    const samples = await trackSubjectWithFfmpeg(createMediaProcessAdapters(), {
      policy: ws.policy,
      inputPath: input,
      temporaryDirectory: ws.temporaryRoot,
      sourceStartUs: 0,
      sourceDurationUs: 4_000_000,
      sourceWidth: 320,
      sourceHeight: 180,
      subject: { x: 60 / 320, y: 90 / 180 },
      designatedAtSourceUs: 0,
    });
    expect(samples).toHaveLength(16);
    const seen = samples.filter((sample) => sample.sourceUs < 2_900_000);
    for (const sample of seen) {
      const expectedX = (60 + 50 * (sample.sourceUs / 1_000_000)) / 320;
      expect(sample.point, String(sample.sourceUs)).not.toBeNull();
      expect(Math.abs((sample.point?.x ?? 0) - expectedX)).toBeLessThan(0.05);
      expect(Math.abs((sample.point?.y ?? 0) - 0.5)).toBeLessThan(0.08);
    }
    expect(
      samples
        .filter((sample) => sample.sourceUs >= 3_100_000)
        .every((sample) => sample.point === null),
    ).toBe(true);
    expect(await readdir(ws.temporaryRoot)).toEqual([]);
  });
});
