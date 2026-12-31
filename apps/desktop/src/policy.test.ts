import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { captureChoices, MAX_WINDOWS } from "./display-capture.js";
import { serviceEnvironment } from "./service-env.js";
import {
  allowPermission,
  editorUrl,
  externalLink,
  isAppUrl,
  isServiceRequest,
} from "./window-policy.js";

const ORIGIN = "http://127.0.0.1:41234";

describe("window policy", () => {
  it("shows only the Local Service's pages", () => {
    expect(isAppUrl(`${ORIGIN}/#session=abc`, ORIGIN)).toBe(true);
    expect(isAppUrl("http://127.0.0.1:41235/", ORIGIN)).toBe(false);
    expect(isAppUrl("https://example.com/", ORIGIN)).toBe(false);
    expect(isAppUrl("file:///etc/passwd", ORIGIN)).toBe(false);
    expect(isAppUrl("not a url", ORIGIN)).toBe(false);
  });

  it("lets requests reach only the Local Service, including its WebSocket", () => {
    expect(isServiceRequest(`${ORIGIN}/api/projects`, ORIGIN)).toBe(true);
    expect(isServiceRequest("ws://127.0.0.1:41234/api/projects/p1/events", ORIGIN)).toBe(true);
    expect(isServiceRequest("blob:http://127.0.0.1:41234/1d2c", ORIGIN)).toBe(true);
    expect(isServiceRequest("data:image/png;base64,AAAA", ORIGIN)).toBe(true);
    expect(isServiceRequest("ws://127.0.0.1:9999/", ORIGIN)).toBe(false);
    expect(isServiceRequest("wss://example.com/", ORIGIN)).toBe(false);
    expect(isServiceRequest("https://example.com/", ORIGIN)).toBe(false);
    expect(isServiceRequest("file:///etc/passwd", ORIGIN)).toBe(false);
  });

  it("opens ordinary web links in the browser and refuses everything else", () => {
    expect(externalLink("https://www.ffmpeg.org/legal.html", ORIGIN)).toBe(
      "https://www.ffmpeg.org/legal.html",
    );
    expect(externalLink(`${ORIGIN}/api/projects`, ORIGIN)).toBeNull();
    expect(externalLink("file:///home/me/video.mp4", ORIGIN)).toBeNull();
    expect(externalLink("javascript:alert(1)", ORIGIN)).toBeNull();
    expect(externalLink("smb://server/share", ORIGIN)).toBeNull();
  });

  it("allows only fullscreen, copying, the microphone, camera and screen, for OpenCut's pages", () => {
    expect(allowPermission("fullscreen", `${ORIGIN}/`, ORIGIN)).toBe(true);
    expect(allowPermission("clipboard-sanitized-write", `${ORIGIN}/`, ORIGIN)).toBe(true);
    expect(allowPermission("media", `${ORIGIN}/`, ORIGIN)).toBe(false);
    // The microphone and the camera, for voice-overs and screen recordings.
    expect(allowPermission("media", `${ORIGIN}/`, ORIGIN, ["audio"])).toBe(true);
    expect(allowPermission("media", `${ORIGIN}/`, ORIGIN, ["audio", "video"])).toBe(true);
    expect(allowPermission("media", `${ORIGIN}/`, ORIGIN, ["video"])).toBe(true);
    expect(allowPermission("media", `${ORIGIN}/`, ORIGIN, ["video", "other"])).toBe(false);
    expect(allowPermission("display-capture", `${ORIGIN}/`, ORIGIN)).toBe(true);
    expect(allowPermission("media", "https://example.com/", ORIGIN, ["audio"])).toBe(false);
    expect(allowPermission("display-capture", "https://example.com/", ORIGIN)).toBe(false);
    expect(allowPermission("geolocation", `${ORIGIN}/`, ORIGIN)).toBe(false);
    expect(allowPermission("fullscreen", "https://example.com/", ORIGIN)).toBe(false);
  });

  it("opens the editor with the session in the fragment", () => {
    expect(editorUrl(ORIGIN, "tok-1")).toBe(`${ORIGIN}/#session=tok-1`);
  });
});

describe("service environment", () => {
  it("keeps the person's settings and pins loopback, a free port, and the editor", () => {
    const env = serviceEnvironment({
      base: { OPENCUT_DATA_ROOT: "/data", OPENCUT_PORT: "4310", PATH: "/usr/bin" },
      editorRoot: "/app/editor",
      bundledToolsDir: null,
      platform: "linux",
      runAsNode: true,
    });
    expect(env).toMatchObject({
      OPENCUT_DATA_ROOT: "/data",
      PATH: "/usr/bin",
      OPENCUT_HOST: "127.0.0.1",
      OPENCUT_PORT: "0",
      OPENCUT_EDITOR_ROOT: "/app/editor",
      ELECTRON_RUN_AS_NODE: "1",
    });
    expect(env.OPENCUT_FFMPEG_PATH).toBeUndefined();
  });

  it("uses FFmpeg shipped with the app when it is there, unless the person chose one", async () => {
    const tools = await mkdtemp(join(tmpdir(), "opencut-tools-"));
    try {
      await writeFile(join(tools, "ffmpeg.exe"), "");
      const env = serviceEnvironment({
        base: { OPENCUT_FFPROBE_PATH: "C:\\ffmpeg\\ffprobe.exe", ELECTRON_RUN_AS_NODE: "1" },
        editorRoot: "C:\\app\\editor",
        bundledToolsDir: tools,
        platform: "win32",
        runAsNode: false,
      });
      expect(env.OPENCUT_FFMPEG_PATH).toBe(join(tools, "ffmpeg.exe"));
      expect(env.OPENCUT_FFPROBE_PATH).toBe("C:\\ffmpeg\\ffprobe.exe");
      expect(env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    } finally {
      await rm(tools, { recursive: true, force: true });
    }
  });

  it("uses whisper.cpp shipped with the app, unless the person chose another model", async () => {
    const whisper = await mkdtemp(join(tmpdir(), "opencut-whisper-"));
    try {
      for (const name of ["whisper-cli", "ggml-base-q5_1.bin", "ggml-silero-v6.2.0.bin"]) {
        await writeFile(join(whisper, name), "");
      }
      const env = serviceEnvironment({
        base: { OPENCUT_WHISPER_MODEL: "/models/ggml-small.bin" },
        editorRoot: "/app/editor",
        bundledToolsDir: null,
        bundledWhisperDir: whisper,
        platform: "linux",
        runAsNode: true,
      });
      expect(env).toMatchObject({
        OPENCUT_WHISPER_PATH: join(whisper, "whisper-cli"),
        OPENCUT_WHISPER_MODEL: "/models/ggml-small.bin",
        OPENCUT_WHISPER_VAD_MODEL: join(whisper, "ggml-silero-v6.2.0.bin"),
      });
      const none = serviceEnvironment({
        base: {},
        editorRoot: "/app/editor",
        bundledToolsDir: null,
        bundledWhisperDir: join(whisper, "missing"),
        platform: "linux",
        runAsNode: true,
      });
      expect(none.OPENCUT_WHISPER_PATH).toBeUndefined();
    } finally {
      await rm(whisper, { recursive: true, force: true });
    }
  });
});

describe("choosing what to share", () => {
  it("lists the screens, then other windows, then Cancel", () => {
    const choices = captureChoices(
      [
        { id: "screen:0", name: "Screen 1" },
        { id: "screen:1", name: "Screen 2" },
      ],
      [
        { id: "window:1", name: "OpenCut" },
        { id: "window:2", name: "Visual Studio Code" },
        { id: "window:3", name: " " },
        { id: "window:4", name: `Slides: ${"x".repeat(80)}` },
      ],
      "OpenCut",
    );
    expect(choices.labels).toEqual([
      "Screen 1",
      "Screen 2",
      "Window: Visual Studio Code",
      `Window: Slides: ${"x".repeat(51)}…`,
      "Cancel",
    ]);
    expect(choices.sources.map((source) => source?.id ?? null)).toEqual([
      "screen:0",
      "screen:1",
      "window:2",
      "window:4",
      null,
    ]);
    const one = captureChoices([{ id: "screen:0", name: "Screen" }], [], "OpenCut");
    expect(one.labels).toEqual(["Entire screen", "Cancel"]);
    const many = captureChoices(
      [],
      Array.from({ length: 20 }, (_, index) => ({
        id: `w${String(index)}`,
        name: `W${String(index)}`,
      })),
      "OpenCut",
    );
    expect(many.labels).toHaveLength(MAX_WINDOWS + 1);
  });
});
