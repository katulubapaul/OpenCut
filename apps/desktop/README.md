# OpenCut desktop app

OpenCut in its own window, for Linux and Windows. It is the same editor as `npm start`:
the app starts OpenCut's local service in the background, then opens the editor in a
window instead of a web browser.

## Run it from the repository

```sh
npm install
npm run desktop
```

`npm install` downloads Electron (about 100 MB) the first time. To skip that download when
you only use the browser version, set `ELECTRON_SKIP_BINARY_DOWNLOAD=1` before
`npm install`.

## Build installable packages

| System  | Command                         | Files in `apps/desktop/release/`              |
| ------- | ------------------------------- | --------------------------------------------- |
| Linux   | `npm run package:desktop:linux` | `OpenCut-<version>-x86_64.AppImage`, `.deb`   |
| Windows | `npm run package:desktop:win`   | `OpenCut-<version>-x64.exe` installer, `.zip` |

Build each system's packages on that system. OpenCut uses two native modules
(`@napi-rs/canvas` for text in exports and `@napi-rs/keyring` for saved credentials), and
`npm install` downloads them only for the system it runs on.

The packages are not signed yet. Windows SmartScreen will warn before the first start.

## FFmpeg

OpenCut needs `ffmpeg` and `ffprobe` to import, preview, and export media.

- **Linux `.deb`:** installs the system's `ffmpeg` package as a dependency.
- **AppImage and Windows:** use FFmpeg from `PATH` (on Windows, `winget install Gyan.FFmpeg`).
- **Shipping FFmpeg with the app:** put `ffmpeg` and `ffprobe` (`.exe` on Windows) in
  `apps/desktop/vendor/ffmpeg/linux/` or `apps/desktop/vendor/ffmpeg/win/` before
  packaging. The app then uses those copies. `OPENCUT_FFMPEG_PATH` and
  `OPENCUT_FFPROBE_PATH` still take priority.

FFmpeg builds are usually licensed under the GPL or LGPL. If you ship FFmpeg with
OpenCut, include its licence and tell people where to get its source code, as the licence
requires. This is a summary, not legal advice; check the licence of the build you use.

## How it works

- The local service runs on Electron's own Node.js and listens on `127.0.0.1` only, on a
  free port chosen at each start. It tells the app its address and session key over a
  private channel; the key is never written to the output or logs.
- The window shows only OpenCut's own pages. It has no Node.js access, runs in
  Chromium's sandbox, and can reach only the local service. Web links open in your
  browser. Only fullscreen, copying and the microphone (for voice-overs) are allowed; the
  camera, location and other permissions are refused.
- Closing the window asks the service to finish saving and to record a clean exit, so the
  next start does not offer crash recovery. If the app itself ends unexpectedly, the
  service stops too.
- Only one copy of the app runs at a time. Starting it again brings the open window
  forward.

## Projects and settings

The desktop app keeps projects in the same place as `npm start` (`~/.opencut`, or
`OPENCUT_DATA_ROOT`), and reads the same settings. Do not run the desktop app and
`npm start` at the same time with the same projects folder.
