# OpenCut

A local-first video editor for lessons and creator videos. It runs on your computer:
your media files are never changed and nothing is uploaded unless you approve it.

## Run it

You need [Node.js](https://nodejs.org) 22 or newer and [FFmpeg](https://ffmpeg.org)
(with `ffmpeg` and `ffprobe` on your `PATH`).

```sh
npm install
npm run build:app
npm start
```

`npm start` prints a link such as `http://127.0.0.1:52817/#session=...`. Open it in your
browser. The link includes a one-time session key, so copy all of it. Each start prints a
new one. Stop OpenCut with `Ctrl+C`.

### Windows

In PowerShell, install the tools once with `winget`, open a new PowerShell window, then
build and start:

```powershell
winget install OpenJS.NodeJS.LTS
winget install Gyan.FFmpeg
# open a new PowerShell window, then:
cd path\to\OpenCut
npm install
npm run build:app
npm start
```

Settings are environment variables. In PowerShell, set each one on its own line before
`npm start`, for example:

```powershell
$env:OPENCUT_PORT = "4310"
$env:OPENCUT_TRANSCRIPTION_PROVIDER = "fake"
npm start
```

To add media, click **Browse for media…** in the media bin and tick the files. You can
also paste full paths into **Files to import**, including the quotes that Windows
**Copy as path** adds.

OpenCut follows your system's light or dark setting. The sun and moon button in the
top bar switches theme, and OpenCut remembers your choice.

## Desktop app

OpenCut can also run in its own window on Linux and Windows:

```sh
npm install
npm run desktop
```

To build an AppImage and `.deb` (on Linux) or an installer (on Windows), see
[apps/desktop/README.md](apps/desktop/README.md).

## Settings

| Variable                                      | What it does                                                                                        |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `OPENCUT_PORT`                                | Fixed port instead of a random free one.                                                            |
| `OPENCUT_DATA_ROOT`                           | Where projects are saved. Default `~/.opencut`.                                                     |
| `OPENCUT_MEDIA_ROOTS`                         | Folders you may import from (separated by `;` on Windows, `:` elsewhere). Default your home folder. |
| `OPENCUT_FFMPEG_PATH`, `OPENCUT_FFPROBE_PATH` | Full paths to FFmpeg and ffprobe when they are not on `PATH`.                                       |
| `OPENCUT_SECRET_STORE=memory`                 | Keep MCP credentials in memory when the computer has no keyring.                                    |
| `OPENCUT_TRANSCRIPTION_PROVIDER=fake`         | Turn on a placeholder transcription service for trying the transcript.                              |
| `OPENCUT_AI_PROVIDER=fake`                    | Add a scripted test planner next to the built-in education planner.                                 |

## Develop

```sh
npm run format:check && npm run lint && npm run typecheck && npm test
```

See [docs/mvp-checkpoint.md](docs/mvp-checkpoint.md) for test requirements, results and
known limitations, and [docs/transitions-text-checkpoint.md](docs/transitions-text-checkpoint.md)
for Transitions and text.

## Licence

OpenCut is released under the [MIT License](LICENSE), with two exceptions:

- `packages/transitions-gl` holds ports of FFmpeg's transition code and is under the
  GNU Lesser General Public License 2.1 or later, like FFmpeg (see its `LICENSE` file).
  Changes to that package must stay under the LGPL; the rest of OpenCut is not affected.
- The fonts in `packages/fonts/files` are under the SIL Open Font License 1.1; each
  font's licence is next to it.

FFmpeg itself is not included. OpenCut runs the FFmpeg installed on your computer.
