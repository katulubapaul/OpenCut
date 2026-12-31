/*
 * Automated accessibility scans and keyboard-only workflows in a real browser
 * (Requirements 10.4–10.6). The editor is served by Vite against the real local service
 * with its media workers, the built-in planner, a fake transcription provider, and the
 * Render Worker, and is driven by headless Chromium.
 *
 * Every workflow below uses only the keyboard: Tab and Shift+Tab to move, Enter and
 * Space to activate, typing into fields, and the editor's shortcuts. axe-core scans the
 * page for WCAG 2.1 A and AA violations at each stage.
 *
 * Skipped unless Chromium, FFmpeg, and the compiled workers are available.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { EducationEditPlanner, FakeTranscriptionProvider } from "@opencut/ai-orchestrator";
import { createForkedMediaWorkerLauncher } from "@opencut/media-worker";
import { createForkedRenderWorkerLauncher } from "@opencut/render-worker";
import { chromium, type Browser, type Locator, type Page } from "playwright-core";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startProjectService } from "../../../local-service/src/projects/project-api.js";
import { sessionMarkerPath } from "../../../local-service/src/recovery/session-marker.js";
import type { LocalServiceHandle } from "../../../local-service/src/server.js";

const EDITOR_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const RENDER_WORKER = fileURLToPath(
  new URL("../../../../workers/render-worker/dist/worker-main.js", import.meta.url),
);
const MEDIA_WORKER = fileURLToPath(
  new URL("../../../../workers/media-worker/dist/worker-main.js", import.meta.url),
);
const AXE_SOURCE = readFileSync(
  createRequire(import.meta.url).resolve("axe-core/axe.min.js"),
  "utf8",
);
const TEST_TIMEOUT_MS = 240_000;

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

function which(name: string): string | null {
  const result = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
  return result.status === 0 ? result.stdout.trim() : null;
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

const browserPath = chromiumPath();
const ffmpegPath = which("ffmpeg");
const ffprobePath = which("ffprobe");
const available =
  browserPath !== null &&
  ffmpegPath !== null &&
  ffprobePath !== null &&
  existsSync(RENDER_WORKER) &&
  existsSync(MEDIA_WORKER);

/** Presses Tab (or Shift+Tab) until `target` has focus. Fails if it never does. */
async function tabTo(
  page: Page,
  target: Locator,
  options: { back?: boolean; max?: number } = {},
): Promise<void> {
  for (let step = 0; step < (options.max ?? 250); step += 1) {
    if (await target.evaluate((element) => element === document.activeElement).catch(() => false))
      return;
    await page.keyboard.press(options.back === true ? "Shift+Tab" : "Tab");
  }
  throw new Error(`Could not reach ${String(target)} with the keyboard`);
}

/** Uses the "Go to panel" navigation, by keyboard, to put focus on a panel heading. */
async function goToPanel(page: Page, name: string): Promise<void> {
  const button = page
    .getByRole("navigation", { name: "Go to panel" })
    .getByRole("button", { name, exact: true });
  await button.focus();
  // Start from the navigation itself; reaching it by Tab is covered once below.
  await page.keyboard.press("Enter");
  await expect.poll(() => page.evaluate(() => document.activeElement?.textContent)).toBe(name);
}

async function scan(page: Page, stage: string): Promise<void> {
  const has = await page.evaluate(() => "axe" in window);
  if (!has) await page.addScriptTag({ content: AXE_SOURCE });
  const violations = await page.evaluate(async () => {
    const axe = (
      window as unknown as {
        axe: {
          run: (
            context: Document,
            options: object,
          ) => Promise<{
            violations: { id: string; impact: string; nodes: { target: string[] }[] }[];
          }>;
        };
      }
    ).axe;
    const result = await axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
    });
    return result.violations.map(
      (item) =>
        `${item.id} (${item.impact}): ${item.nodes
          .map((node) => node.target.join(" "))
          .slice(0, 5)
          .join(", ")}`,
    );
  });
  expect(violations, `accessibility violations at ${stage}`).toEqual([]);
}

describe.skipIf(!available)("accessibility and keyboard-only workflows", () => {
  let workspace: string;
  let mediaRoot: string;
  let dataRoot: string;
  let service: LocalServiceHandle;
  let vite: ViteDevServer;
  let browser: Browser;
  let editorOrigin: string;

  let servicePort = 0;

  async function startService(): Promise<void> {
    ({ handle: service } = await startProjectService(
      { dataRoot, allowedOrigins: [editorOrigin], port: servicePort },
      {
        assetImport: { mediaRoots: [mediaRoot] },
        mediaJobs: {
          launcher: createForkedMediaWorkerLauncher({
            entryPath: MEDIA_WORKER,
            tools: { ffmpegPath, ffprobePath },
          }),
        },
        transcription: { providers: [new FakeTranscriptionProvider()] },
        ai: { providers: [new EducationEditPlanner()] },
        renders: {
          launcher: createForkedRenderWorkerLauncher({
            entryPath: RENDER_WORKER,
            tools: { ffmpegPath, ffprobePath },
          }),
        },
      },
    ));
  }

  beforeAll(async () => {
    workspace = await realpath(await mkdtemp(join(tmpdir(), "opencut-a11y-")));
    mediaRoot = join(workspace, "media");
    dataRoot = join(workspace, "data");
    await mkdir(mediaRoot, { recursive: true });
    const result = spawnSync(ffmpegPath!, [
      "-nostdin",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc2=size=640x360:rate=30:duration=6",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=6",
      "-c:v",
      "libvpx-vp9",
      "-deadline",
      "realtime",
      "-c:a",
      "libopus",
      "-shortest",
      join(mediaRoot, "lesson.webm"),
    ]);
    if (result.status !== 0) throw new Error("ffmpeg failed");
    const port = await freePort();
    editorOrigin = `http://127.0.0.1:${String(port)}`;
    await startService();
    // A restarted service listens on the same port, so the proxy keeps working.
    servicePort = Number(new URL(service.origin).port);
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

  async function openEditor(): Promise<Page> {
    const page = await browser.newPage({ viewport: { width: 1400, height: 1000 } });
    page.on("pageerror", (error) => {
      throw error;
    });
    await page.goto(`${editorOrigin}/#session=${service.sessionToken}`);
    return page;
  }

  it(
    "runs the core workflows by keyboard alone with no accessibility violations",
    async () => {
      const page = await openEditor();
      await page.getByLabel("Project name").waitFor();
      await scan(page, "project browser");

      // Create a project.
      await tabTo(page, page.getByLabel("Project name"));
      await page.keyboard.type("Keyboard lesson");
      await tabTo(page, page.getByRole("button", { name: "Create project" }));
      await page.keyboard.press("Enter");
      await page.getByRole("heading", { level: 2, name: "Keyboard lesson" }).waitFor();

      // The panel navigation is reachable by Tab from the top.
      await tabTo(
        page,
        page
          .getByRole("navigation", { name: "Go to panel" })
          .getByRole("button", { name: "Media bin", exact: true }),
      );
      await page.keyboard.press("Enter");
      // The file picker opens by keyboard, passes the checks, and closes with Escape.
      await tabTo(page, page.getByRole("button", { name: "Browse for media…" }));
      await page.keyboard.press("Enter");
      const picker = page.getByRole("dialog", { name: "Choose media files" });
      await picker
        .getByRole("button", { name: /^Open folder / })
        .first()
        .waitFor();
      await scan(page, "file picker");
      await page.keyboard.press("Escape");
      await picker.waitFor({ state: "detached" });
      await tabTo(page, page.getByLabel("Files to import"));
      await page.keyboard.type(join(mediaRoot, "lesson.webm"));
      await tabTo(page, page.getByRole("button", { name: "Import", exact: true }));
      await page.keyboard.press("Enter");
      await page.getByTestId("import-status").filter({ hasText: "Imported 1" }).waitFor();
      await tabTo(page, page.getByRole("button", { name: "Add lesson.webm to timeline" }));
      await page.keyboard.press("Enter");
      const clips = page.locator(".timeline-clip");
      await clips.first().waitFor();

      // Timeline: select the clip, move the playhead, split, undo, redo.
      await goToPanel(page, "Timeline");
      const firstClip = clips.first();
      await tabTo(page, firstClip);
      // Adding selected the clip; Escape clears the selection and Enter selects it again.
      await page.keyboard.press("Escape");
      await expect.poll(() => firstClip.getAttribute("aria-pressed")).toBe("false");
      await page.keyboard.press("Enter");
      await expect.poll(() => firstClip.getAttribute("aria-pressed")).toBe("true");
      await page.keyboard.press("Shift+ArrowRight");
      await page.keyboard.press("Shift+ArrowRight");
      await page.keyboard.press("s");
      await expect.poll(() => clips.count()).toBe(2);
      await page.keyboard.press("Control+z");
      await expect.poll(() => clips.count()).toBe(1);
      await page.keyboard.press("Control+Shift+z");
      await expect.poll(() => clips.count()).toBe(2);

      // Preview: play and pause with K.
      await page.keyboard.press("k");
      await expect
        .poll(() => page.getByTestId("preview-position").textContent())
        .toContain("playing");
      await page.keyboard.press("k");
      await expect
        .poll(() => page.getByTestId("preview-position").textContent())
        .not.toContain("playing");

      // Transcript: transcribe, select words, propose and approve a removal.
      await goToPanel(page, "Transcript");
      await tabTo(page, page.getByRole("button", { name: "Transcribe lesson.webm…" }));
      await page.keyboard.press("Enter");
      const transcribe = page.getByRole("form", { name: "Transcribe lesson.webm" });
      await tabTo(page, transcribe.getByRole("button", { name: "Review what will be sent" }));
      await page.keyboard.press("Enter");
      // The test provider runs on this computer, so nothing is sent.
      const send = page.getByRole("button", { name: "Transcribe", exact: true });
      await send.waitFor();
      await tabTo(page, send);
      await page.keyboard.press("Enter");
      await page.getByText("Transcription finished.").waitFor({ timeout: 60_000 });
      const words = page.getByRole("listbox", { name: "Transcript of lesson.webm" });
      await tabTo(page, words);
      await page.keyboard.press("Shift+ArrowRight");
      await page.keyboard.press("Delete");
      const approveRemoval = page.getByRole("button", { name: "Approve removal" });
      await tabTo(page, approveRemoval);
      await scan(page, "transcript removal proposal");
      const position = page.getByTestId("preview-position");
      const durationOf = async () =>
        ((await position.textContent()) ?? "").match(/of (\S+)/)?.[1] ?? "";
      const before = await durationOf();
      await page.keyboard.press("Enter");
      // The removal shortens the timeline.
      await expect.poll(durationOf).not.toBe(before);

      // Captions: generate from the transcript, then edit one caption's text.
      await goToPanel(page, "Captions");
      await tabTo(
        page,
        page
          .getByRole("group", { name: "Generate captions" })
          .getByRole("button", { name: "Generate captions" }),
      );
      await page.keyboard.press("Enter");
      const caption = page
        .locator('.timeline-track[data-track-kind="caption"] .timeline-clip')
        .first();
      await caption.waitFor({ timeout: 30_000 });
      await goToPanel(page, "Timeline");
      await tabTo(page, caption);
      await page.keyboard.press("Enter");
      await goToPanel(page, "Captions");
      const captionText = page.getByLabel("Caption text");
      await tabTo(page, captionText);
      await page.keyboard.press("Control+a");
      await page.keyboard.type("Edited by keyboard");
      await tabTo(page, page.getByRole("button", { name: "Apply caption changes" }));
      await page.keyboard.press("Enter");
      await expect.poll(() => caption.getAttribute("aria-label")).toContain("Edited by keyboard");

      // AI plan: ask, review what is sent, send, approve one change.
      await goToPanel(page, "AI edit plan");
      const request = page.getByRole("form", { name: "Ask for an edit plan" });
      await tabTo(page, request.getByLabel("What should change?"));
      await page.keyboard.type("Add chapters");
      await tabTo(page, request.getByRole("button", { name: "Review what will be sent" }));
      await page.keyboard.press("Enter");
      const sendPlan = page.getByRole("button", { name: "Send and ask for a plan" });
      await sendPlan.waitFor();
      // Focus moved to the confirmation by itself.
      await expect
        .poll(() => sendPlan.evaluate((element) => element === document.activeElement))
        .toBe(true);
      await page.keyboard.press("Enter");
      await page
        .getByTestId("plan-status")
        .filter({ hasText: "Plan ready" })
        .waitFor({ timeout: 30_000 });
      await scan(page, "plan ready for review");
      const approve = page.getByRole("button", { name: /^Approve: / }).first();
      await tabTo(page, approve);
      await page.keyboard.press("Enter");
      await page.getByTestId("item-state").filter({ hasText: "Applied" }).first().waitFor();
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid")))
        .toBe("item-state");

      // Save with the shortcut (focus outside any text field).
      await goToPanel(page, "Timeline");
      await page.keyboard.press("Control+s");
      await page.getByTestId("save-status").filter({ hasText: "All changes saved" }).waitFor();

      // Export: start by keyboard, follow status, reach the download link.
      await goToPanel(page, "Export");
      await tabTo(page, page.getByRole("button", { name: "Export YouTube video" }));
      await page.keyboard.press("Enter");
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-testid")))
        .toBe("render-status");
      await page
        .getByTestId("render-status")
        .filter({ hasText: "Finished" })
        .waitFor({ timeout: 120_000 });
      const download = page.getByRole("link", { name: /^Download / });
      await download.waitFor();
      await tabTo(page, download);

      // The shortcut list opens with the keyboard.
      const help = page.locator(".keyboard-help summary");
      await tabTo(page, help, { back: true });
      await page.keyboard.press("Enter");
      await page.getByTestId("keyboard-shortcuts").waitFor();
      await scan(page, "editor after every workflow");
      // The headless browser prefers a light appearance, so the checks above covered the
      // light theme. Switch to the dark theme by keyboard and check again.
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("light");
      await tabTo(page, page.getByRole("button", { name: "Switch to the dark theme" }));
      await page.keyboard.press("Enter");
      expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
      // Buttons fade their colours for 120 ms; check the settled colours.
      await page.waitForTimeout(400);
      await scan(page, "editor in the dark theme");
      await page.close();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "adds and edits Transitions, Text Overlays, placement, and animation by keyboard alone",
    async () => {
      const page = await openEditor();
      await tabTo(page, page.getByLabel("Project name"));
      await page.keyboard.type("Titles by keyboard");
      await page.keyboard.press("Enter");
      await page.getByRole("heading", { level: 2, name: "Titles by keyboard" }).waitFor();
      await goToPanel(page, "Media bin");
      await tabTo(page, page.getByLabel("Files to import"));
      await page.keyboard.type(join(mediaRoot, "lesson.webm"));
      await tabTo(page, page.getByRole("button", { name: "Import", exact: true }));
      await page.keyboard.press("Enter");
      await page.getByTestId("import-status").filter({ hasText: "Imported 1" }).waitFor();
      await tabTo(page, page.getByRole("button", { name: "Add lesson.webm to timeline" }));
      await page.keyboard.press("Enter");
      const videoClips = page.locator('.timeline-track[data-track-kind="video"] .timeline-clip');
      await videoClips.first().waitFor();

      // Split the clip at 3 s, so two pieces meet at a Cut with media to spare.
      await goToPanel(page, "Timeline");
      await tabTo(page, videoClips.first());
      for (let step = 0; step < 3; step += 1) await page.keyboard.press("Shift+ArrowRight");
      await page.keyboard.press("s");
      await expect.poll(() => videoClips.count()).toBe(2);
      await tabTo(page, videoClips.first());
      if ((await videoClips.first().getAttribute("aria-pressed")) !== "true") {
        await page.keyboard.press("Enter");
      }

      // Transitions: search the picker and choose a kind for the Cut.
      await goToPanel(page, "Transitions");
      const panel = page.getByRole("region", { name: "Transitions" });
      await tabTo(page, panel.getByRole("radio", { name: /^Cut to / }));
      await tabTo(page, panel.getByRole("searchbox", { name: "Search transitions" }));
      await page.keyboard.type("wipe left");
      // "Wipe left", "Wipe from top left", and "Wipe from bottom left".
      await panel.getByText("3 transitions.").waitFor();
      await tabTo(page, panel.getByRole("button", { name: "Wipe left", exact: true }).first());
      await page.keyboard.press("Enter");
      const marker = page.getByRole("button", { name: /^Wipe left transition, 0\.5 seconds/ });
      await marker.waitFor();
      await scan(page, "Transitions tab with a Transition");
      // Its length, by keyboard.
      await tabTo(page, panel.getByRole("spinbutton", { name: "Duration (seconds)" }));
      await page.keyboard.press("Control+a");
      await page.keyboard.type("1");
      await page.keyboard.press("Enter");
      await page.getByRole("button", { name: /^Wipe left transition, 1 second/ }).waitFor();
      // The marker on the Timeline is reachable and removes the Transition with Delete.
      await tabTo(page, page.getByRole("button", { name: /^Wipe left transition/ }));
      await page.keyboard.press("Delete");
      await expect
        .poll(() => page.getByRole("button", { name: /^Wipe left transition/ }).count())
        .toBe(0);
      await page.keyboard.press("Control+z");
      await page.getByRole("button", { name: /^Wipe left transition/ }).waitFor();

      // Text: add text with T at the playhead, then type and style it.
      await goToPanel(page, "Timeline");
      await page.keyboard.press("t");
      const textClip = page.locator('.timeline-track[data-track-kind="graphic"] .timeline-clip');
      await textClip.first().waitFor();
      await goToPanel(page, "Text");
      const text = page.getByRole("region", { name: "Text" });
      await tabTo(page, text.getByRole("textbox", { name: "Text", exact: true }));
      await page.keyboard.press("Control+a");
      await page.keyboard.type("Fractions");
      await page.keyboard.press("Enter");
      await page.keyboard.type("made simple");
      await page.keyboard.press("Control+Enter");
      await expect
        .poll(() => textClip.first().getAttribute("aria-label"))
        .toMatch(/^Fractions\s+made simple/);
      await tabTo(page, text.getByRole("button", { name: "Big title" }));
      await page.keyboard.press("Enter");
      await expect.poll(() => textClip.first().getAttribute("aria-label")).toContain("in: Pop");
      // An In animation chosen from its list with the arrow keys.
      await tabTo(page, text.getByRole("combobox", { name: "In animation" }));
      await page.keyboard.press("ArrowDown");
      await expect.poll(() => textClip.first().getAttribute("aria-label")).not.toContain("in: Pop");
      await scan(page, "Text tab");

      // Placement on the Preview: focus the overlay's frame and nudge it.
      const frame = page.getByRole("group", { name: /^Fractions made simple, text\./ });
      await tabTo(page, frame);
      await page.keyboard.press("Shift+ArrowRight");
      await page.keyboard.press("Shift+ArrowRight");
      await page.getByRole("status").filter({ hasText: "At 20, " }).first().waitFor();
      await expect
        .poll(() =>
          text.getByRole("spinbutton", { name: "Across (pixels from centre)" }).inputValue(),
        )
        .toBe("20");
      await scan(page, "Preview handles focused");
      // Enter on the frame edits the text.
      await page.keyboard.press("Enter");
      await expect
        .poll(() => page.evaluate(() => document.activeElement?.hasAttribute("data-text-editor")))
        .toBe(true);

      // The same views in the dark theme.
      await tabTo(page, page.getByRole("button", { name: "Switch to the dark theme" }), {
        back: true,
      });
      await page.keyboard.press("Enter");
      await page.waitForTimeout(400);
      await scan(page, "Text tab in the dark theme");
      await goToPanel(page, "Transitions");
      await page.waitForTimeout(200);
      await scan(page, "Transitions tab in the dark theme");
      await page.close();
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "offers recovery after an unexpected exit and restores it by keyboard",
    async () => {
      const page = await openEditor();
      await tabTo(page, page.getByLabel("Project name"));
      await page.keyboard.type("Crash lesson");
      await page.keyboard.press("Enter");
      await page.getByRole("heading", { level: 2, name: "Crash lesson" }).waitFor();
      // An unsaved edit, made with the keyboard, for recovery to bring back.
      await tabTo(
        page,
        page
          .getByRole("navigation", { name: "Go to panel" })
          .getByRole("button", { name: "Media bin", exact: true }),
      );
      await page.keyboard.press("Enter");
      await tabTo(page, page.getByLabel("Files to import"));
      await page.keyboard.type(join(mediaRoot, "lesson.webm"));
      await tabTo(page, page.getByRole("button", { name: "Import", exact: true }));
      await page.keyboard.press("Enter");
      await page.getByTestId("import-status").filter({ hasText: "Imported 1" }).waitFor();
      await tabTo(page, page.getByRole("button", { name: "Add lesson.webm to timeline" }));
      await page.keyboard.press("Enter");
      await page.locator(".timeline-clip").first().waitFor();
      await page.close();

      // Stop the service, then mark its session as never closed, as a crash leaves it.
      await service.close();
      const marker = JSON.parse(readFileSync(sessionMarkerPath(dataRoot), "utf8")) as Record<
        string,
        unknown
      >;
      await writeFile(
        sessionMarkerPath(dataRoot),
        JSON.stringify({ ...marker, state: "active", endedAt: null }),
      );
      await startService();

      const next = await openEditor();
      const prompt = next.getByRole("heading", { name: "Recover work after an unexpected exit" });
      await prompt.waitFor({ timeout: 30_000 });
      await scan(next, "recovery prompt");
      const restore = next.getByRole("button", {
        name: /^(Restore project|Keep recovered edits): Crash lesson$/,
      });
      await tabTo(next, restore);
      await next.keyboard.press("Enter");
      // The offer is answered and announced; the prompt no longer offers it.
      await expect.poll(() => restore.count()).toBe(0);
      await expect
        .poll(async () => (await next.getByRole("status").allTextContents()).join(" "))
        .toMatch(/Crash lesson/);
      await next.close();
    },
    TEST_TIMEOUT_MS,
  );
});
