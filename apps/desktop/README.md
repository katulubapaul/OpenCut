# OpenCut desktop app

OpenCut, the open source video editor for educational content, in its own window, for
Linux and Windows. It is the same editor as `npm start`:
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

| System  | Commands                                                                                                                                 | Files in `apps/desktop/release/`                                                        |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Linux   | `node apps/desktop/scripts/fetch-ffmpeg.mjs linux`, `node apps/desktop/scripts/fetch-whisper.mjs linux`, `npm run package:desktop:linux` | `OpenCut-<version>-linux-x86_64.AppImage`, `OpenCut-<version>-linux-amd64.deb`          |
| Windows | `node apps/desktop/scripts/fetch-ffmpeg.mjs win`, `node apps/desktop/scripts/fetch-whisper.mjs win`, `npm run package:desktop:win`       | `OpenCut-Setup-<version>-windows-x64.exe`, `OpenCut-<version>-windows-x64-portable.zip` |

Build each system's packages on that system. OpenCut uses two native modules
(`@napi-rs/canvas` for text in exports and `@napi-rs/keyring` for saved credentials), and
`npm install` downloads them only for the system it runs on.

`scripts/smoke-packaged.mjs` checks a package without a display. It starts the packaged
app's service, imports a generated video, exports an MP4 and saves a PNG frame:

```sh
node apps/desktop/scripts/smoke-packaged.mjs apps/desktop/release/linux-unpacked
```

The packages are not signed yet. Windows SmartScreen warns before the first start.

## Releases

`.github/workflows/release.yml` builds both systems' packages on GitHub Actions, with
FFmpeg, and runs the smoke test on each. Pull requests that change the desktop app run
it too. To release:

1. Set `version` in `apps/desktop/package.json` and write `docs/releases/v<version>.md`
   (the release notes).
2. Merge, then push a tag for that version on `main`: `git tag v0.1.0 && git push origin v0.1.0`.
3. The workflow creates a draft release with the four packages, the FFmpeg source and
   `SHA256SUMS.txt`. Check it, then publish it.

## Speech recognition (whisper.cpp)

The packages also ship speech recognition that runs on the computer.
`scripts/fetch-whisper.mjs linux|win` downloads one pinned whisper.cpp release build,
Whisper's multilingual "base" model quantized to 5 bits (60 MB) and the Silero voice
activity model (1 MB), checks their SHA-256, and puts them in `vendor/whisper/<os>/`. On
Linux it adds the build machine's `libgomp.so.1` (OpenMP), and on Windows the Microsoft
C++ runtime DLLs from Visual Studio, so whisper.cpp starts on computers without them. The
app sets `OPENCUT_WHISPER_PATH`, `OPENCUT_WHISPER_MODEL` and `OPENCUT_WHISPER_VAD_MODEL`
to those files unless the person set them. The Linux build needs glibc 2.34 or newer
(Ubuntu 22.04, Debian 12).

## FFmpeg

OpenCut needs `ffmpeg` and `ffprobe` to import, preview, and export media. The packages
ship them: `scripts/fetch-ffmpeg.mjs` downloads one pinned FFmpeg 8.1 build from
[BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds) (GPL, shared libraries),
checks its SHA-256, and puts the programs and their libraries in
`vendor/ffmpeg/<linux|win>/`. The app then uses those copies; `OPENCUT_FFMPEG_PATH` and
`OPENCUT_FFPROBE_PATH` still take priority. Without that folder, the app uses FFmpeg from
`PATH` (on Windows, `winget install Gyan.FFmpeg`).

FFmpeg builds with H.264 encoding are licensed under the GPL. The script writes the
build's licence (`FFMPEG-LICENSE.txt`) and where to get its source (`FFMPEG-SOURCE.txt`)
next to the programs, and the release workflow attaches the FFmpeg source to each
release, as the licence requires. This is a summary, not legal advice.

To move to a newer FFmpeg build, change `RELEASE`, `VERSION`, the commits and the two
SHA-256 values at the top of `scripts/fetch-ffmpeg.mjs`, then run the tests with that
FFmpeg on `PATH`.

## How it works

- The local service runs on Electron's own Node.js and listens on `127.0.0.1` only, on a
  free port chosen at each start. It tells the app its address and session key over a
  private channel; the key is never written to the output or logs.
- The window shows only OpenCut's own pages. It has no Node.js access, runs in
  Chromium's sandbox, and can reach only the local service. Web links open in your
  browser. Only fullscreen, copying, the microphone, the camera and screen capture (for
  voice-overs and screen recordings) are allowed; location and other permissions are
  refused. Electron has no screen picker on Windows and Linux, so a screen recording asks
  in a native dialog which screen or window to record (the computer's sound is offered on
  Windows only).
- Closing the window asks the service to finish saving and to record a clean exit, so the
  next start does not offer crash recovery. If the app itself ends unexpectedly, the
  service stops too.
- Only one copy of the app runs at a time. Starting it again brings the open window
  forward.

## Projects and settings

The desktop app keeps projects in the same place as `npm start` (`~/.opencut`, or
`OPENCUT_DATA_ROOT`), and reads the same settings. Do not run the desktop app and
`npm start` at the same time with the same projects folder.
