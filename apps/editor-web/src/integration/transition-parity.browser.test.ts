/*
 * Transition parity (Requirement 4.2): for every Transition Kind at the start, middle,
 * and end of its duration, the exported frame matches the Preview frame with a mean
 * absolute difference of at most 3% of the pixel range.
 *
 * The export side compiles a project per Transition Kind with the Render Graph and renders
 * it with FFmpeg. The Preview side draws the same project and times in headless Chromium
 * with the editor's compositor and WebGL transition drawing. Both use still pictures of
 * the canvas size.
 *
 * The export is H.264 in yuv420p, which stores colour at half resolution. For pictures
 * with detail at the pixel level, such as a dissolve halfway through, that alone changes
 * a frame by more than 3% (17% for the dissolve), whatever drew it. So each Preview frame
 * is encoded with the export's settings before it is compared, and the comparison
 * measures how the transitions differ, not what the codec loses.
 *
 * Skipped unless Chromium and FFmpeg are available. Set OPENCUT_CHROMIUM_PATH to a
 * Chromium or chrome-headless-shell executable, or install Playwright's Chromium.
 */
import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type { ProjectSnapshotV1, SourceAssetV1, TransitionV1 } from "@opencut/contracts";
import { buildFfmpegPlan, compileRenderGraph, EXPORT_PRESETS } from "@opencut/render-graph";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { TRANSITION_KINDS } from "@opencut/transitions";
import { chromium, type Browser, type Page } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ParityFrameRequest, ParityPage } from "../test-support/parity-page.js";

const EDITOR_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TEST_TIMEOUT_MS = 600_000;
const S = 1_000_000;
const WIDTH = 320;
const HEIGHT = 180;
const FPS = 30;
/** The Transition runs from 0.5 s to 1.5 s, centred on the Cut at 1 s. */
const SAMPLES = [
  { name: "start", timeUs: 500_000 },
  { name: "middle", timeUs: S },
  { name: "end", timeUs: 1_500_000 },
] as const;
const TOLERANCE_PERCENT = 3;

function chromiumPath(): string | null {
  const configured = process.env["OPENCUT_CHROMIUM_PATH"];
  if (configured !== undefined && configured !== "")
    return existsSync(configured) ? configured : null;
  try {
    const bundled = chromium.executablePath();
    return existsSync(bundled) ? bundled : null;
  } catch {
    return null;
  }
}

const hasTool = (name: string) => spawnSync(name, ["-version"], { stdio: "ignore" }).status === 0;
const browserPath = chromiumPath();
const available = browserPath !== null && hasTool("ffmpeg");
const run = promisify(execFile);

function picture(id: string, uri: string): Partial<SourceAssetV1> {
  return {
    id,
    kind: "image",
    sourceUri: uri,
    probe: {
      format: "png_pipe",
      durationUs: 10 * S,
      sizeBytes: 1,
      streams: [
        {
          index: 0,
          kind: "video",
          codec: "png",
          durationUs: 10 * S,
          width: WIDTH,
          height: HEIGHT,
          frameRate: null,
          sampleRate: null,
          channels: null,
        },
      ],
    },
  };
}

/** Picture "a" for 0-1 s and "b" for 1-2 s, joined by a 1 s Transition of `kind`. */
function project(kind: string, uris: { a: string; b: string }): ProjectSnapshotV1 {
  const builder = new ProjectBuilder(`parity-${kind}`);
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, picture("a", uris.a));
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, picture("b", uris.b));
  builder.withTrack("video", { id: "v" });
  for (const [id, startUs] of [
    ["a", 0],
    ["b", S],
  ] as const) {
    builder.withClip("v", id, {
      id,
      timelineStartUs: startUs,
      timelineDurationUs: S,
      sourceStartUs: 0,
      sourceDurationUs: S,
      gain: null,
    });
  }
  const snapshot = builder.build() as ProjectSnapshotV1;
  const variant = snapshot.variants[snapshot.activeVariantId];
  if (variant === undefined) throw new Error("No variant");
  const transition: TransitionV1 = {
    id: "t",
    kind,
    fromClipId: "a",
    toClipId: "b",
    durationUs: S,
    easing: "linear",
    audioCrossfade: false,
  };
  snapshot.variants[snapshot.activeVariantId] = {
    ...variant,
    tracks: variant.tracks.map((track) => ({ ...track, transitions: [transition] })),
  };
  return snapshot;
}

/** Mean absolute difference of two RGB frames, in percent of the range. */
function meanDifference(exported: Buffer, preview: Buffer): number {
  let sum = 0;
  for (let index = 0; index < WIDTH * HEIGHT * 3; index += 1) {
    sum += Math.abs(exported[index]! - preview[index]!);
  }
  return (sum / (WIDTH * HEIGHT * 3) / 255) * 100;
}

describe.skipIf(!available)("Transition parity between Preview and export", () => {
  let workspace: string;
  let vite: ViteDevServer;
  let browser: Browser;
  let page: Page;
  let uris: { a: string; b: string };
  let images: Record<string, string>;

  beforeAll(async () => {
    workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-parity-")));
    // Two detailed pictures with colour, edges, and gradients.
    const paths = { a: join(workspace, "a.png"), b: join(workspace, "b.png") };
    for (const [name, source] of [
      ["a", `testsrc2=s=${String(WIDTH)}x${String(HEIGHT)}:d=1`],
      ["b", `mandelbrot=s=${String(WIDTH)}x${String(HEIGHT)}`],
    ] as const) {
      await run("ffmpeg", [
        ...["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", source],
        ...["-frames:v", "1", "-pix_fmt", "rgb24", paths[name]],
      ]);
    }
    uris = { a: pathToFileURL(paths.a).href, b: pathToFileURL(paths.b).href };
    images = {
      a: (await readFile(paths.a)).toString("base64"),
      b: (await readFile(paths.b)).toString("base64"),
    };

    vite = await createServer({
      root: EDITOR_ROOT,
      configFile: false,
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, hmr: false },
    });
    await vite.listen();
    const address = vite.httpServer?.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    browser = await chromium.launch({
      ...(browserPath === null ? {} : { executablePath: browserPath }),
      args: ["--no-sandbox"],
    });
    page = await browser.newPage();
    await page.goto(`http://127.0.0.1:${String(port)}/src/test-support/parity-page.ts`);
    await page.addScriptTag({
      type: "module",
      content: [
        'import { createParityPage } from "/src/test-support/parity-page.ts";',
        "window.openCutParity = createParityPage();",
      ].join("\n"),
    });
    await page.waitForFunction(() => "openCutParity" in window);
    await page.evaluate(
      (loaded) =>
        (window as unknown as { openCutParity: ParityPage }).openCutParity.loadImages(loaded),
      images,
    );
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    await browser?.close();
    await vite?.close();
    if (workspace !== undefined) await rm(workspace, { recursive: true, force: true });
  });

  /** The exported frames at the sample times, as RGB bytes. */
  async function exportFrames(kind: string): Promise<Buffer[]> {
    const renders = join(workspace, "renders");
    await mkdir(renders, { recursive: true });
    const output = join(renders, `${kind}.mp4`);
    const preset = {
      ...EXPORT_PRESETS.youtube,
      width: WIDTH,
      height: HEIGHT,
      fps: FPS,
      video: { ...EXPORT_PRESETS.youtube.video, speed: "ultrafast" as const, crf: 1 },
    };
    const graph = compileRenderGraph(project(kind, uris), {
      preset,
      outputPath: output,
      renderRoot: renders,
    });
    const plan = buildFfmpegPlan(graph, {
      scriptPath: (index) => join(workspace, `${String(index)}.ass`),
    });
    await run("ffmpeg", [
      ...["-hide_banner", "-loglevel", "error", "-y"],
      ...plan.inputs.flatMap((input) => [...input.options, "-i", input.path]),
      ...["-filter_complex", plan.filterComplex, ...plan.outputOptions, plan.outputPath],
    ]);
    const select = SAMPLES.map(({ timeUs }) => `eq(n\\,${String((timeUs * FPS) / S)})`).join("+");
    const { stdout } = await run(
      "ffmpeg",
      [
        ...["-hide_banner", "-loglevel", "error", "-i", output],
        ...["-vf", `select=${select}`, "-fps_mode", "passthrough"],
        ...["-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
      ],
      { encoding: "buffer", maxBuffer: 1 << 26 },
    );
    const size = WIDTH * HEIGHT * 3;
    expect(stdout.length).toBe(size * SAMPLES.length);
    return SAMPLES.map((_, index) => stdout.subarray(index * size, (index + 1) * size));
  }

  /** `frames` (RGBA) encoded and decoded as the export encodes, as RGB bytes. */
  async function encodedLikeExport(frames: readonly Buffer[]): Promise<Buffer[]> {
    const raw = join(workspace, "preview.rgba");
    const encoded = join(workspace, "preview.mp4");
    await writeFile(raw, Buffer.concat(frames));
    await run("ffmpeg", [
      ...["-hide_banner", "-loglevel", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgba"],
      ...["-s", `${String(WIDTH)}x${String(HEIGHT)}`, "-r", String(FPS), "-i", raw],
      ...["-vf", "format=yuv420p,setsar=1", "-c:v", "libx264", "-preset", "ultrafast"],
      ...["-crf", "1", "-profile:v", "high", "-pix_fmt", "yuv420p", encoded],
    ]);
    const { stdout } = await run(
      "ffmpeg",
      [
        ...["-hide_banner", "-loglevel", "error", "-i", encoded],
        ...["-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
      ],
      { encoding: "buffer", maxBuffer: 1 << 26 },
    );
    const size = WIDTH * HEIGHT * 3;
    return frames.map((_, index) => stdout.subarray(index * size, (index + 1) * size));
  }

  it(
    "matches within 3% for every Transition Kind at its start, middle, and end",
    async () => {
      const results: Record<string, Record<string, number>> = {};
      const failures: string[] = [];
      for (const { id } of TRANSITION_KINDS) {
        const exported = await exportFrames(id);
        const requests: ParityFrameRequest[] = SAMPLES.map(({ timeUs }) => ({
          snapshot: project(id, uris),
          timeUs,
        }));
        const drawn = await page.evaluate(
          ({ requests, width }) =>
            (window as unknown as { openCutParity: ParityPage }).openCutParity.draw(
              requests,
              width,
            ),
          { requests, width: WIDTH },
        );
        const preview = await encodedLikeExport(
          drawn.map((frame) => Buffer.from(frame.pixels, "base64")),
        );
        results[id] = {};
        SAMPLES.forEach(({ name }, index) => {
          const frame = drawn[index];
          if (frame === undefined) throw new Error("No Preview frame");
          // The Preview must use the transition, not its dissolve fallback.
          if (frame.simplified !== 0) failures.push(`${id} at ${name}: drawn as a dissolve`);
          const difference = meanDifference(exported[index]!, preview[index]!);
          results[id]![name] = Math.round(difference * 100) / 100;
          if (difference > TOLERANCE_PERCENT) {
            failures.push(`${id} at ${name}: ${difference.toFixed(2)}% different`);
          }
        });
      }
      expect(Object.keys(results)).toHaveLength(TRANSITION_KINDS.length);
      expect(failures).toEqual([]);
      const worst = Math.max(...Object.values(results).flatMap((each) => Object.values(each)));
      console.info(`Transition parity: largest mean difference ${worst.toFixed(2)}%`);
      expect(worst).toBeLessThanOrEqual(TOLERANCE_PERCENT);
    },
    TEST_TIMEOUT_MS,
  );
});
