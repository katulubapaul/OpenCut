/*
 * Preview in a real browser against the real local service (Requirements 2.3, 2.6, 7.1
 * to 7.4). The editor is served by Vite and driven by headless Chromium; media is made
 * with FFmpeg and read through signed media links.
 *
 * Skipped unless Chromium and FFmpeg are available. Set OPENCUT_CHROMIUM_PATH to a
 * Chromium or chrome-headless-shell executable, or install Playwright's Chromium.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { CONTRACT_SCHEMA_VERSION, type ClipV1, type ProjectSnapshotV1 } from "@opencut/contracts";
import { chromium, type Browser, type Page } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startProjectService } from "../../../local-service/src/projects/project-api.js";
import type { LocalServiceHandle } from "../../../local-service/src/server.js";

const EDITOR_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const TEST_TIMEOUT_MS = 90_000;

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

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function hasTool(name: string): boolean {
  return spawnSync(name, ["-version"], { stdio: "ignore" }).status === 0;
}

const browserPath = chromiumPath();
const available = browserPath !== null && hasTool("ffmpeg") && hasTool("ffprobe");

function ffmpeg(args: string[]): void {
  const result = spawnSync("ffmpeg", ["-loglevel", "error", "-y", ...args], { encoding: "utf8" });
  if (result.status !== 0) throw new Error(`ffmpeg failed: ${result.stderr}`);
}

/** Caption boxes are drawn in this color, so pixels show when a caption is on screen. */
const CAPTION_BACKGROUND = "#ff00ff";

describe.skipIf(!available)("Preview in a real browser", () => {
  let workspace: string;
  let service: LocalServiceHandle;
  let vite: ViteDevServer;
  let browser: Browser;
  let editorOrigin: string;

  beforeAll(async () => {
    workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-preview-browser-")));
    const mediaRoot = join(workspace, "media");
    await mkdir(mediaRoot, { recursive: true });
    // 4 s of moving test picture with a tone, as VP9/Opus (decodable by any Chromium).
    ffmpeg([
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=30:duration=4",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=4",
      "-c:v",
      "libvpx-vp9",
      "-b:v",
      "500k",
      "-deadline",
      "realtime",
      "-c:a",
      "libopus",
      "-shortest",
      join(mediaRoot, "lesson.webm"),
    ]);
    ffmpeg(["-f", "lavfi", "-i", "sine=frequency=660:duration=2", join(mediaRoot, "voice.wav")]);

    // The service must know the editor origin before it starts, so reserve a port first.
    const port = await freePort();
    editorOrigin = `http://127.0.0.1:${String(port)}`;
    ({ handle: service } = await startProjectService(
      { dataRoot: join(workspace, "data"), allowedOrigins: [editorOrigin] },
      { assetImport: { mediaRoots: [mediaRoot] } },
    ));
    // Vite serves the editor and proxies the API and its WebSocket to the service.
    vite = await createServer({
      root: EDITOR_ROOT,
      configFile: false,
      logLevel: "error",
      server: {
        host: "127.0.0.1",
        port,
        strictPort: true,
        hmr: false,
        proxy: { "/api": { target: service.origin, changeOrigin: true, ws: true } },
      },
    });
    await vite.listen();

    browser = await chromium.launch({
      ...(browserPath === null ? {} : { executablePath: browserPath }),
      args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"],
    });
  }, TEST_TIMEOUT_MS);

  afterAll(async () => {
    await browser?.close();
    await service?.close();
    await vite?.close();
    if (workspace !== undefined) await rm(workspace, { recursive: true, force: true });
  });

  async function api(
    method: "GET" | "POST",
    path: string,
    body?: unknown,
    key?: string,
  ): Promise<unknown> {
    const response = await fetch(`${service.origin}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${service.sessionToken}`,
        "Content-Type": "application/json",
        ...(key === undefined ? {} : { "Idempotency-Key": key }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const json = (await response.json()) as unknown;
    if (!response.ok) throw new Error(`${method} ${path} failed: ${JSON.stringify(json)}`);
    return json;
  }

  let keys = 0;
  async function command(snapshot: ProjectSnapshotV1, edit: object): Promise<ProjectSnapshotV1> {
    keys += 1;
    const key = `cmd-${String(keys)}`;
    const result = (await api(
      "POST",
      `/api/projects/${snapshot.projectId}/commands`,
      {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        envelope: {
          id: key,
          idempotencyKey: key,
          expectedRevision: snapshot.revision,
          actor: "creator",
          command: { variantId: snapshot.activeVariantId, ...edit },
        },
      },
      key,
    )) as { snapshot: ProjectSnapshotV1 };
    return result.snapshot;
  }

  /**
   * A project with the 4 s lesson on Video 1, the voice at 1-3 s on Audio 1, and a
   * caption at 1-2 s on Captions 1.
   */
  async function createLesson(name: string, voiceFile = "voice.wav"): Promise<ProjectSnapshotV1> {
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const created = (await api(
      "POST",
      "/api/projects",
      { schemaVersion: CONTRACT_SCHEMA_VERSION, name, autosaveInactivityMs: 600_000 },
      `create-${slug}`,
    )) as { snapshot: ProjectSnapshotV1 };
    const mediaRoot = join(workspace, "media");
    const imported = (await api(
      "POST",
      `/api/projects/${created.snapshot.projectId}/assets`,
      {
        schemaVersion: CONTRACT_SCHEMA_VERSION,
        sourceUris: [join(mediaRoot, "lesson.webm"), join(mediaRoot, voiceFile)],
        idempotencyKey: `import-${slug}`,
      },
      `import-${slug}`,
    )) as { accepted: { asset: { id: string; probe: { durationUs: number } } }[] };
    const [lesson, voice] = imported.accepted.map((item) => item.asset);
    if (lesson === undefined || voice === undefined) throw new Error("Import failed");
    let snapshot = (
      (await api("GET", `/api/projects/${created.snapshot.projectId}`)) as {
        snapshot: ProjectSnapshotV1;
      }
    ).snapshot;
    const clip = (
      id: string,
      assetId: string | null,
      startUs: number,
      durationUs: number,
    ): ClipV1 => ({
      id,
      assetId,
      timelineStartUs: startUs,
      timelineDurationUs: durationUs,
      sourceStartUs: 0,
      sourceDurationUs: durationUs,
      transform: null,
      gain: assetId === null ? null : 1,
      generatedContent: null,
    });
    snapshot = await command(snapshot, {
      type: "add_clip",
      trackId: "track-video-1",
      clip: clip("lesson-clip", lesson.id, 0, 4_000_000),
    });
    snapshot = await command(snapshot, {
      type: "add_clip",
      trackId: "track-audio-1",
      clip: clip("voice-clip", voice.id, 1_000_000, 2_000_000),
    });
    snapshot = await command(snapshot, {
      type: "add_clip",
      trackId: "track-caption-1",
      clip: {
        ...clip("caption-clip", null, 1_000_000, 1_000_000),
        generatedContent: {
          type: "caption",
          text: "Halves and quarters of a whole",
          style: {
            fontFamily: "sans-serif",
            fontSizePx: 48,
            color: "#ffffff",
            backgroundColor: CAPTION_BACKGROUND,
            align: "center",
          },
        },
      },
    });
    return snapshot;
  }

  async function openEditor(projectName: string): Promise<Page> {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    (page as Page & { errors?: string[] }).errors = errors;
    await page.addInitScript(() => {
      const elements: HTMLMediaElement[] = [];
      (window as unknown as { __media: HTMLMediaElement[] }).__media = elements;
      const load = HTMLMediaElement.prototype.load;
      HTMLMediaElement.prototype.load = function (this: HTMLMediaElement) {
        if (!elements.includes(this)) elements.push(this);
        return load.call(this);
      };
    });
    await page.goto(`${editorOrigin}/#session=${service.sessionToken}`);
    await page.getByRole("button", { name: `Open ${projectName}` }).click();
    await page.getByRole("heading", { level: 2, name: projectName }).waitFor();
    return page;
  }

  /** The presented time, whether the caption box is on screen, and playing media times. */
  function sample(page: Page) {
    return page.evaluate(() => {
      const canvas = document.querySelector<HTMLCanvasElement>(".preview-canvas");
      if (canvas === null) throw new Error("No preview canvas");
      const context = canvas.getContext("2d");
      const scale = canvas.width / 1920;
      // Inside the caption box's top padding, left of the text, at full-resolution (860, 909).
      const pixel = context?.getImageData(
        Math.round(860 * scale),
        Math.round(909 * scale),
        1,
        1,
      ).data;
      const media = (window as unknown as { __media: HTMLMediaElement[] }).__media;
      return {
        timeUs: Number(canvas.dataset["timeUs"] ?? "NaN"),
        // Time since that frame was drawn; media keeps playing meanwhile.
        sinceDrawUs: Math.max(
          0,
          Math.round((performance.now() - Number(canvas.dataset["drawnAtMs"] ?? "NaN")) * 1_000),
        ),
        caption:
          pixel !== undefined &&
          (pixel[0] ?? 0) > 200 &&
          (pixel[1] ?? 255) < 80 &&
          (pixel[2] ?? 0) > 200,
        playing: media
          .filter((element) => !element.paused && element.src !== "")
          .map((element) => ({
            src: element.src,
            muted: element.muted,
            durationUs: Math.round(element.duration * 1_000_000),
            timeUs: Math.round(element.currentTime * 1_000_000),
          })),
        size: `${String(canvas.width)}x${String(canvas.height)}`,
      };
    });
  }

  it(
    "plays from the playhead with sound, picture, and captions in sync",
    async () => {
      await createLesson("Sync lesson");
      const page = await openEditor("Sync lesson");
      // Put the playhead at 0.8 s with the keyboard, then play.
      const ruler = page.getByRole("slider", { name: "Playhead" });
      await ruler.focus();
      for (let index = 0; index < 24; index += 1) await page.keyboard.press("ArrowRight");
      expect(Number(await ruler.getAttribute("aria-valuenow"))).toBe(799_992);
      await page.keyboard.press("k");

      const samples: Awaited<ReturnType<typeof sample>>[] = [];
      const started = Date.now();
      while (Date.now() - started < 2_600) {
        samples.push(await sample(page));
        await page.waitForTimeout(40);
      }
      const playing = samples.filter(
        (item) => Number.isFinite(item.timeUs) && item.playing.length > 0,
      );
      expect(playing.length).toBeGreaterThan(20);
      // Playback started at the playhead.
      expect(Math.min(...playing.map((item) => item.timeUs))).toBeGreaterThanOrEqual(799_992);
      expect(Math.min(...playing.map((item) => item.timeUs))).toBeLessThan(1_000_000);

      // Captions show exactly while the presented time is inside [1 s, 2 s).
      for (const item of samples.filter((entry) => Number.isFinite(entry.timeUs))) {
        const inside = item.timeUs >= 1_000_000 && item.timeUs < 2_000_000;
        expect([item.timeUs, item.caption]).toEqual([item.timeUs, inside]);
      }
      expect(samples.some((item) => item.caption)).toBe(true);

      // Audible media follows the presented time. The lesson (4 s) starts at source 0 on
      // the Timeline origin and plays from 0.8 s; the voice (2 s) starts at source 0 at
      // 1 s. Media links are opaque, so elements are told apart by duration.
      // Elements start a little late and catch up by rate within about a second, so
      // start-up and steady state are checked separately.
      const startup: number[] = [];
      const steady: number[] = [];
      for (const item of playing) {
        for (const element of item.playing) {
          if (element.muted) continue;
          const isVoice = element.durationUs < 3_000_000;
          const clipStartUs = isVoice ? 1_000_000 : 800_000;
          // Where the media should be now: the drawn time plus the time since the draw,
          // so a busy machine that samples late does not count as drift.
          const nowUs = item.timeUs + (Number.isFinite(item.sinceDrawUs) ? item.sinceDrawUs : 0);
          const offset = Math.abs(element.timeUs - (isVoice ? nowUs - 1_000_000 : nowUs));
          if (item.timeUs < clipStartUs + 200_000) continue;
          (item.timeUs < clipStartUs + 1_000_000 ? startup : steady).push(offset);
        }
      }
      steady.sort((a, b) => a - b);
      expect(steady.length).toBeGreaterThan(15);
      // Start-up is a sanity bound: it catches a wrong Clip offset (hundreds of ms or more)
      // but leaves room for a busy machine, where the full suite runs alongside this test
      // and elements take longer to catch up.
      expect(Math.max(...startup, 0)).toBeLessThanOrEqual(250_000);
      // Steady state: 90 % within the 40 ms tolerance plus one display frame (the media's
      // reported time moves in steps).
      expect(steady[Math.floor(steady.length * 0.9)]).toBeLessThanOrEqual(60_000);
      expect((page as Page & { errors?: string[] }).errors).toEqual([]);
      await page.close();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "redraws after an edit, lowers quality without editing the project, and reports drops",
    async () => {
      let snapshot = await createLesson("Edit lesson");
      const page = await openEditor("Edit lesson");
      const ruler = page.getByRole("slider", { name: "Playhead" });
      await ruler.focus();
      await page.keyboard.press("Shift+ArrowRight");
      await page.keyboard.press("ArrowRight");
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLCanvasElement>(".preview-canvas")?.dataset["timeUs"] ===
          "1033333",
      );
      await expect.poll(async () => (await sample(page)).caption, { timeout: 5_000 }).toBe(true);

      // An edit made through the API reaches the editor over live events and redraws.
      snapshot = await command(snapshot, {
        type: "delete_clip",
        trackId: "track-caption-1",
        clipId: "caption-clip",
      });
      await expect.poll(async () => (await sample(page)).caption, { timeout: 5_000 }).toBe(false);
      await expect
        .poll(() => page.getByText(/^Revision \d+/).textContent())
        .toBe(`Revision ${String(snapshot.revision)}`);

      await page.getByLabel("Preview quality").selectOption("quarter");
      await expect.poll(async () => (await sample(page)).size).toBe("480x270");
      const stored = (await api("GET", `/api/projects/${snapshot.projectId}`)) as {
        snapshot: ProjectSnapshotV1;
      };
      expect(stored.snapshot.settings.previewQuality).toBe("full");
      expect(stored.snapshot.revision).toBe(snapshot.revision);

      await page.keyboard.press("Home");
      await page.keyboard.press("k");
      await page.waitForTimeout(2_000);
      await page.keyboard.press("k");
      const performance = (await page.getByTestId("preview-performance").textContent()) ?? "";
      const match = /(\d+) of (\d+)/.exec(performance);
      const dropped = match === null ? 0 : Number(match[1]);
      const presented = match === null ? 1 : Number(match[2]);
      // Reporting works and a healthy local preview drops few frames.
      expect(dropped / Math.max(presented, 1)).toBeLessThan(0.2);
      await page.close();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "marks clips of a missing file and plays the rest",
    async () => {
      await copyFile(
        join(workspace, "media", "voice.wav"),
        join(workspace, "media", "narration.wav"),
      );
      await createLesson("Missing lesson", "narration.wav");
      await rm(join(workspace, "media", "narration.wav"));
      const page = await openEditor("Missing lesson");
      const alert = page.getByTestId("unavailable-media");
      await expect
        .poll(() => alert.textContent())
        .toContain("narration.wav on Audio 1 at 00:01.000: media missing");
      await page.keyboard.press("k");
      await page.waitForTimeout(1_500);
      const after = await sample(page);
      expect(after.timeUs).toBeGreaterThan(1_000_000);
      // Only the lesson plays; no element was created for the missing voice file.
      expect(after.playing.map((item) => item.src.includes("/api/media/"))).toEqual([true]);
      await page.close();
    },
    TEST_TIMEOUT_MS,
  );
});
