import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { app, BrowserWindow, desktopCapturer, dialog, Menu, session, shell } from "electron";

import { captureChoices } from "./display-capture.js";

import { serviceEnvironment } from "./service-env.js";
import { ServiceStartError, startLocalService, type RunningService } from "./service-process.js";
import {
  allowPermission,
  editorUrl,
  externalLink,
  isAppUrl,
  isServiceRequest,
} from "./window-policy.js";

/*
 * OpenCut's desktop app: it starts the Local Service on this computer, then shows the
 * editor in its own window. Projects, media, and exports work exactly as with
 * `npm start`; the window replaces the web browser.
 */

const require = createRequire(import.meta.url);
const servicePackage = dirname(require.resolve("@opencut/local-service/package.json"));
const editorPackage = dirname(require.resolve("@opencut/editor-web/package.json"));

let service: RunningService | null = null;
let mainWindow: BrowserWindow | null = null;
let quitting = false;

function log(line: string): void {
  console.log(`[service] ${line}`);
}

function showStartError(error: unknown): void {
  const details =
    error instanceof ServiceStartError && error.output.length > 0
      ? `\n\nLast messages from the service:\n${error.output.slice(-8).join("\n")}`
      : "";
  dialog.showErrorBox(
    "OpenCut could not start",
    `${error instanceof Error ? error.message : String(error)}${details}`,
  );
}

function createWindow(origin: string, sessionToken: string): BrowserWindow {
  const window = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    show: false,
    title: "OpenCut",
    autoHideMenuBar: true,
    backgroundColor: "#111318",
    webPreferences: {
      // The editor is an ordinary web page: no Node.js, no preload script, and the page
      // runs in Chromium's process sandbox.
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });

  window.once("ready-to-show", () => window.show());

  // Only OpenCut's own pages are shown; web links open in the web browser.
  window.webContents.setWindowOpenHandler(({ url }) => {
    const link = externalLink(url, origin);
    if (link !== null) void shell.openExternal(link);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    if (isAppUrl(url, origin)) return;
    event.preventDefault();
    const link = externalLink(url, origin);
    if (link !== null) void shell.openExternal(link);
  });
  window.webContents.on("will-attach-webview", (event) => event.preventDefault());

  void window.loadURL(editorUrl(origin, sessionToken));
  return window;
}

async function launch(): Promise<void> {
  service = await startLocalService({
    execPath: process.execPath,
    entryPath: join(servicePackage, "dist", "main.js"),
    env: serviceEnvironment({
      base: process.env,
      editorRoot: join(editorPackage, "dist-app"),
      bundledToolsDir: app.isPackaged ? join(process.resourcesPath, "ffmpeg") : null,
      bundledWhisperDir: app.isPackaged ? join(process.resourcesPath, "whisper") : null,
      platform: process.platform,
      runAsNode: true,
    }),
    onOutput: log,
  });
  const { ready } = service;

  if (!ready.editor) {
    throw new Error("The editor is missing from this copy of OpenCut. Reinstall OpenCut.");
  }

  const defaultSession = session.defaultSession;
  defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    const mediaTypes = "mediaTypes" in details ? (details.mediaTypes ?? []) : [];
    callback(allowPermission(permission, contents.getURL(), ready.origin, mediaTypes));
  });
  defaultSession.setPermissionCheckHandler((_contents, permission, requestingOrigin, details) =>
    allowPermission(
      permission,
      requestingOrigin,
      ready.origin,
      details.mediaType === undefined ? [] : [details.mediaType],
    ),
  );
  // Screen recording: the person picks a screen or window in a native dialog.
  defaultSession.setDisplayMediaRequestHandler((request, callback) => {
    if (!isAppUrl(request.securityOrigin, ready.origin) || mainWindow === null) {
      callback(null);
      return;
    }
    const owner = mainWindow;
    void (async () => {
      try {
        const sources = await desktopCapturer.getSources({
          types: ["screen", "window"],
          thumbnailSize: { width: 0, height: 0 },
        });
        const choices = captureChoices(
          sources.filter((source) => source.id.startsWith("screen:")),
          sources.filter((source) => source.id.startsWith("window:")),
          owner.getTitle(),
        );
        const { response } = await dialog.showMessageBox(owner, {
          type: "question",
          title: "Record the screen",
          message: "What do you want to record?",
          buttons: [...choices.labels],
          defaultId: 0,
          cancelId: choices.labels.length - 1,
          noLink: true,
        });
        const chosen = choices.sources[response] ?? null;
        const source = chosen === null ? undefined : sources.find((item) => item.id === chosen.id);
        if (source === undefined) {
          callback(null);
          return;
        }
        // The computer's sound can be captured on Windows only.
        callback(
          request.audioRequested && process.platform === "win32"
            ? { video: source, audio: "loopback" }
            : { video: source },
        );
      } catch {
        callback(null);
      }
    })();
  });
  // Requests may only go to the Local Service (the page's own CSP says the same).
  defaultSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isServiceRequest(details.url, ready.origin) });
  });

  mainWindow = createWindow(ready.origin, ready.sessionToken);
  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  void service.exited.then(({ code, signal }) => {
    if (quitting) return;
    dialog.showErrorBox(
      "OpenCut stopped",
      `OpenCut's local service stopped unexpectedly (${
        signal === null ? `exit code ${String(code)}` : `signal ${signal}`
      }). Your edits are saved as you make them; open OpenCut again to continue.\n\n${
        service?.recentOutput().slice(-8).join("\n") ?? ""
      }`,
    );
    quitting = true;
    app.quit();
  });
}

if (!app.requestSingleInstanceLock()) {
  // OpenCut is already open: the other copy shows its window instead (second-instance).
  app.quit();
} else {
  app.setName("OpenCut");
  app.on("second-instance", () => {
    if (mainWindow === null) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.on("window-all-closed", () => app.quit());

  // Before quitting, the service saves and records a clean exit, so the next launch does
  // not offer crash recovery.
  let stopped = false;
  app.on("before-quit", (event) => {
    quitting = true;
    if (stopped || service === null) return;
    event.preventDefault();
    const running = service;
    void running.stop().finally(() => {
      stopped = true;
      app.quit();
    });
  });

  void app.whenReady().then(async () => {
    if (process.platform !== "darwin") Menu.setApplicationMenu(null);
    try {
      await launch();
    } catch (error) {
      showStartError(error);
      quitting = true;
      app.quit();
    }
  });
}
