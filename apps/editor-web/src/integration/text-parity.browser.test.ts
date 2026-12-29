/*
 * Text parity (Requirement 9.3): for sample Text Overlays at several times in their
 * duration, the exported frame matches the Preview frame within the region of the text
 * with a mean absolute difference of at most 4% of the pixel range.
 *
 * The samples are every Title Preset plus overlays that use the other fonts, italics,
 * boxes, letter spacing, and the animations with the most moving parts (letter and word
 * reveals, blur, glow, rotation Keyframes). The export side is a real Render Job: the
 * Render Worker draws the overlays with @napi-rs/canvas and FFmpeg encodes them. The
 * Preview side is the editor's compositor in headless Chromium with the fonts loaded
 * from the font route, as the editor loads them.
 *
 * As in the transition parity test, each Preview frame is encoded with the export's
 * settings before comparing, so the test measures the text, not what H.264 loses.
 *
 * Skipped unless Chromium and FFmpeg are available.
 */
import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type {
  ClipAnimationV1,
  ClipV1,
  ProjectSnapshotV1,
  TextStyleV1,
  VisualTransform,
} from "@opencut/contracts";
import { fontFilePath } from "@opencut/fonts/node";
import { createMediaProcessAdapters } from "@opencut/media-process";
import { compileRenderGraph, EXPORT_PRESETS } from "@opencut/render-graph";
import { runRenderJob } from "@opencut/render-worker";
import { ProjectBuilder } from "@opencut/test-fixtures";
import { BASE_TEXT_STYLE, placeTitlePreset, TITLE_PRESETS } from "@opencut/timeline-core";
import { chromium, type Browser, type Page } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ParityFrameRequest, ParityPage } from "../test-support/parity-page.js";

const EDITOR_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TEST_TIMEOUT_MS = 600_000;
const S = 1_000_000;
const WIDTH = 1920;
const HEIGHT = 1080;
const FPS = 30;
const CLIP_US = 2 * S;
/** Frames of each Clip compared: early in its In, late in its In, the middle, in its Out. */
const SAMPLE_FRAMES = [4, 12, 30, 54];
const TOLERANCE_PERCENT = 4;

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
const available = browserPath !== null && hasTool("ffmpeg") && hasTool("ffprobe");
const run = promisify(execFile);

interface Sample {
  readonly name: string;
  readonly text: string;
  readonly style: TextStyleV1;
  readonly transform: VisualTransform | null;
  readonly animation: ClipAnimationV1;
}

const enter = (
  preset: NonNullable<ClipAnimationV1["in"]>["preset"],
  easing: NonNullable<ClipAnimationV1["in"]>["easing"] = "ease_out",
): ClipAnimationV1 => ({
  in: { preset, durationUs: 600_000, easing },
  out: { preset: "fade", durationUs: 400_000, easing: "ease_in" },
  emphasis: null,
  keyframes: [],
});

const SAMPLES: readonly Sample[] = [
  ...TITLE_PRESETS.map((preset): Sample => {
    const placed = placeTitlePreset(preset, { safeZonePreset: "youtube", aspectRatio: "16:9" });
    return {
      name: preset.id,
      text: preset.id === "quote" ? "Learning never\nexhausts the mind." : `${preset.name} 123`,
      style: placed.textStyle,
      transform: placed.transform,
      animation: placed.animation,
    };
  }),
  {
    name: "letters rise, Bebas Neue, letter spacing",
    text: "FRACTIONS",
    style: { ...BASE_TEXT_STYLE, fontId: "bebas_neue", fontSizePx: 160, letterSpacingPx: 12 },
    transform: null,
    animation: enter("letters_rise", "linear"),
  },
  {
    name: "typewriter, JetBrains Mono, box",
    text: "x = 3 / 4",
    style: {
      ...BASE_TEXT_STYLE,
      fontId: "jetbrains_mono",
      fontWeight: 500,
      box: { color: "rgba(20, 30, 90, 0.85)", paddingPx: 24, radiusPx: 16 },
    },
    transform: null,
    animation: enter("typewriter", "linear"),
  },
  {
    name: "word by word, Lora italic",
    text: "Halves and quarters",
    style: { ...BASE_TEXT_STYLE, fontId: "lora", italic: true, fontWeight: 400, shadow: null },
    transform: null,
    animation: enter("word_by_word", "linear"),
  },
  {
    name: "blur in, Caveat, glow",
    text: "Nice work!",
    style: { ...BASE_TEXT_STYLE, fontId: "caveat", fontSizePx: 140, color: "#ffd166" },
    transform: null,
    animation: {
      ...enter("blur_in"),
      emphasis: { preset: "glow", periodUs: 800_000, strength: 0.8 },
    },
  },
  {
    name: "spin in, rotation Keyframes, outline",
    text: "Turn",
    style: { ...BASE_TEXT_STYLE, outline: { color: "#e63946", widthPx: 5 } },
    transform: null,
    animation: {
      ...enter("spin_in", "back"),
      keyframes: [
        { atUs: 600_000, property: "rotation", value: 0, easing: "ease_in_out" },
        { atUs: 1_500_000, property: "rotation", value: 20, easing: "linear" },
        { atUs: 600_000, property: "x", value: -0.1, easing: "elastic" },
        { atUs: 1_500_000, property: "x", value: 0.1, easing: "linear" },
      ],
    },
  },
];

/** The samples one after another on a graphic Track, over nothing (black). */
function project(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("text-parity");
  builder.withTrack("graphic", { id: "g" });
  SAMPLES.forEach((sample, index) => {
    builder.withClip("g", null, {
      id: `sample-${String(index)}`,
      timelineStartUs: index * CLIP_US,
      timelineDurationUs: CLIP_US,
      transform: sample.transform,
      generatedContent: {
        type: "text",
        text: sample.text,
        style: {
          fontFamily: "sans-serif",
          fontSizePx: 40,
          color: "#ffffff",
          backgroundColor: null,
          align: "center",
        },
        textStyle: sample.style,
      },
    } as Partial<ClipV1>);
  });
  // The builder makes plain Clips; the animations are set afterwards.
  const snapshot = builder.build() as ProjectSnapshotV1;
  const variant = snapshot.variants[snapshot.activeVariantId]!;
  snapshot.variants[snapshot.activeVariantId] = {
    ...variant,
    tracks: variant.tracks.map((track) => ({
      ...track,
      clips: track.clips.map((clip) => ({
        ...clip,
        animation: SAMPLES[Number(clip.id.replace("sample-", ""))]!.animation,
      })),
    })),
  };
  return snapshot;
}

/**
 * Mean absolute difference, in percent, over the region where either frame has text
 * (pixels brighter than the black background), grown by 4 pixels.
 */
function textRegionDifference(a: Buffer, b: Buffer): { percent: number; pixels: number } {
  const lit = (frame: Buffer, pixel: number) =>
    frame[pixel * 3]! + frame[pixel * 3 + 1]! + frame[pixel * 3 + 2]! > 24;
  let left = WIDTH;
  let right = -1;
  let top = HEIGHT;
  let bottom = -1;
  for (let y = 0; y < HEIGHT; y += 1) {
    for (let x = 0; x < WIDTH; x += 1) {
      const pixel = y * WIDTH + x;
      if (!lit(a, pixel) && !lit(b, pixel)) continue;
      left = Math.min(left, x);
      right = Math.max(right, x);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y);
    }
  }
  if (right < 0) return { percent: 0, pixels: 0 };
  const grow = 4;
  [left, top] = [Math.max(0, left - grow), Math.max(0, top - grow)];
  [right, bottom] = [Math.min(WIDTH - 1, right + grow), Math.min(HEIGHT - 1, bottom + grow)];
  let sum = 0;
  let count = 0;
  for (let y = top; y <= bottom; y += 1) {
    for (let x = left; x <= right; x += 1) {
      for (let channel = 0; channel < 3; channel += 1) {
        const index = (y * WIDTH + x) * 3 + channel;
        sum += Math.abs(a[index]! - b[index]!);
      }
      count += 1;
    }
  }
  return { percent: (sum / (count * 3) / 255) * 100, pixels: count };
}

describe.skipIf(!available)("Text parity between Preview and export", () => {
  let workspace: string;
  let vite: ViteDevServer;
  let browser: Browser;
  let page: Page;

  beforeAll(async () => {
    workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-text-parity-")));
    vite = await createServer({
      root: EDITOR_ROOT,
      configFile: false,
      logLevel: "error",
      server: { host: "127.0.0.1", port: 0, hmr: false },
      plugins: [
        {
          name: "font-route",
          configureServer(server) {
            server.middlewares.use((request, response, next) => {
              const match = /^\/api\/fonts\/([^/?]+)$/.exec(request.url ?? "");
              if (match === null) return next();
              const path = fontFilePath(decodeURIComponent(match[1] ?? ""));
              if (path === null) {
                response.statusCode = 404;
                response.end();
                return;
              }
              void readFile(path).then((bytes) => {
                response.setHeader("Content-Type", "font/ttf");
                response.end(bytes);
              });
            });
          },
        },
      ],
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
    await page.evaluate(() =>
      (window as unknown as { openCutParity: ParityPage }).openCutParity.loadFonts(),
    );
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    await browser?.close();
    await vite?.close();
    if (workspace !== undefined) await rm(workspace, { recursive: true, force: true });
  });

  /** Renders the project with a real Render Job; returns the sampled frames as RGB. */
  async function exportFrames(snapshot: ProjectSnapshotV1, frames: readonly number[]) {
    const projectRoot = join(workspace, "project");
    const directories = {
      projectRoot,
      temporaryRoot: join(projectRoot, "temporary"),
      renderOutputRoot: join(projectRoot, "renders"),
    };
    const graph = compileRenderGraph(snapshot, {
      preset: {
        ...EXPORT_PRESETS.youtube,
        width: WIDTH,
        height: HEIGHT,
        fps: FPS,
        video: { ...EXPORT_PRESETS.youtube.video, speed: "ultrafast", crf: 1 },
      },
      outputPath: join(directories.renderOutputRoot, "text.mp4"),
      renderRoot: directories.renderOutputRoot,
    });
    const output = await runRenderJob(
      {
        protocolVersion: 1,
        jobId: "text-parity",
        projectId: snapshot.projectId,
        graph,
        directories,
        mediaRoots: [workspace],
        workDirectory: join(directories.temporaryRoot, "renders", "text-parity"),
        timeoutMs: TEST_TIMEOUT_MS,
      },
      { media: createMediaProcessAdapters() },
    );
    const select = frames.map((frame) => `eq(n\\,${String(frame)})`).join("+");
    const { stdout } = await run(
      "ffmpeg",
      [
        ...["-hide_banner", "-loglevel", "error", "-i", output.path],
        ...["-vf", `select=${select}`, "-fps_mode", "passthrough"],
        ...["-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
      ],
      { encoding: "buffer", maxBuffer: 1 << 30 },
    );
    const size = WIDTH * HEIGHT * 3;
    expect(stdout.length).toBe(size * frames.length);
    return frames.map((_, index) => stdout.subarray(index * size, (index + 1) * size));
  }

  /** Preview frames (RGBA), encoded and decoded as the export encodes, as RGB. */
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
      { encoding: "buffer", maxBuffer: 1 << 30 },
    );
    const size = WIDTH * HEIGHT * 3;
    return frames.map((_, index) => stdout.subarray(index * size, (index + 1) * size));
  }

  it(
    "matches within 4% in the text region for every sample at four times",
    async () => {
      const snapshot = project();
      const frames = SAMPLES.flatMap((_, index) =>
        SAMPLE_FRAMES.map((frame) => index * ((CLIP_US / S) * FPS) + frame),
      );
      const exported = await exportFrames(snapshot, frames);
      const requests: ParityFrameRequest[] = frames.map((frame) => ({
        snapshot,
        timeUs: Math.round((frame * S) / FPS),
      }));
      const drawn = await page.evaluate(
        ({ requests, width }) =>
          (window as unknown as { openCutParity: ParityPage }).openCutParity.draw(requests, width),
        { requests, width: WIDTH },
      );
      const preview = await encodedLikeExport(
        drawn.map((frame) => Buffer.from(frame.pixels, "base64")),
      );
      const failures: string[] = [];
      let worst = 0;
      let textFrames = 0;
      frames.forEach((frame, index) => {
        const sample = SAMPLES[Math.floor(index / SAMPLE_FRAMES.length)]!;
        const { percent, pixels } = textRegionDifference(exported[index]!, preview[index]!);
        if (pixels > 0) textFrames += 1;
        worst = Math.max(worst, percent);
        if (percent > TOLERANCE_PERCENT) {
          failures.push(`${sample.name}, frame ${String(frame)}: ${percent.toFixed(2)}% different`);
        }
      });
      console.info(`Text parity: largest mean difference in the text ${worst.toFixed(2)}%`);
      // The animations ran: each sample's In frames differ from its middle frame.
      SAMPLES.forEach((sample, index) => {
        const first = index * SAMPLE_FRAMES.length;
        if (exported[first]!.equals(exported[first + 2]!)) {
          failures.push(`${sample.name}: the export did not animate`);
        }
        if (preview[first]!.equals(preview[first + 2]!)) {
          failures.push(`${sample.name}: the Preview did not animate`);
        }
      });
      expect(failures).toEqual([]);
      // Nearly every sampled frame shows text (a reveal may show none at its first frame).
      expect(textFrames).toBeGreaterThan(frames.length - SAMPLES.length);
    },
    TEST_TIMEOUT_MS,
  );
});
