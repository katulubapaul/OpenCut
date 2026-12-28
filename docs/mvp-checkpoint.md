# OpenCut MVP Final Checkpoint

This records the final checkpoint (task 13.3) for the focused MVP in
`.kiro/specs/opencut-ai-video-editor/`. It lists how to run and check the project, the
results of the checkpoint run, and the known limitations.

## Running OpenCut locally

Requirements: Node.js 22 or newer, and FFmpeg with ffprobe (built with libass for captions).

```sh
npm install
npm run build:deps
npm run build --workspace=@opencut/local-service

# Terminal 1: the Local Service
OPENCUT_PORT=4310 OPENCUT_ALLOWED_ORIGINS=http://127.0.0.1:5173 \
  npm start --workspace=@opencut/local-service

# Terminal 2: the editor
OPENCUT_PORT=4310 npm run dev --workspace=@opencut/editor-web
```

The service prints a link of the form `http://127.0.0.1:4310/#session=<token>`. The service
does not serve the editor itself, so open the same link on the editor's port instead:
`http://127.0.0.1:5173/#session=<token>`. The editor's development server forwards `/api`
to the service.

Environment variables read by the Local Service:

| Variable                              | Meaning                                                               |
| ------------------------------------- | --------------------------------------------------------------------- |
| `OPENCUT_DATA_ROOT`                   | Where projects and the database live. Default `~/.opencut`.           |
| `OPENCUT_HOST`, `OPENCUT_PORT`        | Listening address. Default `127.0.0.1` and a random free port.        |
| `OPENCUT_ALLOWED_ORIGINS`             | Comma-separated browser origins allowed to call the service.          |
| `OPENCUT_MEDIA_ROOTS`                 | Folders media may be imported from. Default the home directory.       |
| `OPENCUT_FFMPEG_PATH`                 | FFmpeg binary. Default: searched on `PATH`.                           |
| `OPENCUT_FFPROBE_PATH`                | ffprobe binary. Default: searched on `PATH`.                          |
| `OPENCUT_MEDIA_JOB_CONCURRENCY`       | Parallel media jobs, 1 to 4.                                          |
| `OPENCUT_SECRET_STORE=memory`         | Keep MCP Credentials in memory when there is no OS keyring.           |
| `OPENCUT_AI_PROVIDER=fake`            | Add the scripted test planner next to the built-in education planner. |
| `OPENCUT_TRANSCRIPTION_PROVIDER=fake` | Enable the local placeholder transcription provider.                  |

## Validation commands

```sh
npm run format:check
npm run lint
npm run typecheck
npm test
```

`npm test` runs every unit, property, worker, integration and browser test. The browser tests run last, on their own (`npm run test:browser`), because their timing checks are unreliable on a machine busy with the rest of the suite. Tests that need
FFmpeg, a Chromium binary or the compiled workers skip themselves when those are missing. Set
`OPENCUT_CHROMIUM_PATH` to a Chromium or Chrome headless shell binary to run the browser
tests, and put `ffmpeg` and `ffprobe` on `PATH` for the media, render and smoke tests. Setting
`UPDATE_GOLDENS=1` rewrites the export golden thumbnails in
`apps/local-service/src/integration/goldens/`.

## Checkpoint results

Environment: Linux x86_64 (Amazon Linux 2023), Node.js v24.24.0, FFmpeg 7.0.2 static build,
Chrome for Testing headless shell 151.0.7922.10.

| Check                            | Result                                                                           |
| -------------------------------- | -------------------------------------------------------------------------------- |
| `npm run format:check`           | Passed                                                                           |
| `npm run lint`                   | Passed, no warnings                                                              |
| `npm run typecheck`              | Passed                                                                           |
| `npm test`                       | 99 test files, 656 tests passed, none skipped                                    |
| Property tests                   | 12 files, one per correctness property, all passed                               |
| Migrations from a clean database | Passed (see below)                                                               |
| Worker tests                     | Media worker and render worker suites passed                                     |
| Browser tests                    | `preview.browser.test.ts` (3) and `accessibility.browser.test.ts` (2) passed     |
| Accessibility checks             | Keyboard-only workflows with axe-core WCAG 2.0/2.1 A and AA rules: no violations |
| YouTube smoke render             | Picture-in-picture export matched the Preview golden, probe valid                |
| TikTok smoke render              | Vertical split export matched the Preview golden, probe valid                    |
| End-to-end MVP workflow          | `mvp-workflow.test.ts` passed                                                    |
| Security regression suite        | `security-regression.test.ts` (9) passed                                         |

Migrations from a clean database were checked two ways. The project-store migration tests
passed (15 tests). The built Local Service was also started on an empty data root: it
created `opencut.sqlite` at schema version 10 with every expected table, including
`mcp_tool_calls` (migration 9) and `render_jobs` (migration 10).

### Issues found and fixed during the checkpoint

- `apps/local-service` built only with the root `build:deps` script. Its own `build:deps`
  left out `preview-engine`, `render-graph` and `render-worker`, so
  `npm run build --workspace=@opencut/local-service` failed on a clean checkout. The
  package script now builds the same dependencies as the root script.
- The editor had no committed development server configuration, so it could not reach the
  Local Service. `apps/editor-web/vite.config.ts` now forwards `/api` (HTTP and WebSocket) to
  the service on `OPENCUT_PORT`. A browser check against this configuration created a
  project with no console errors.
- Two tests failed now and then when the whole suite ran at once, and passed when run alone.
  - Four editor panel tests (Transcript, MCP, plan drawer and accessibility) opened a
    project and then checked focus. Opening a project moves focus to its heading, and on a
    busy machine that could happen after the panel had focused its own control. The shared
    test helpers now wait for the heading to get focus first. The editor itself was correct.
  - The Preview sync browser test allowed 150 ms of drift while media elements catch up in
    their first second, and saw 190 ms under load. That start-up bound is now 250 ms, which
    still catches a wrong Clip offset. The steady-state check (90 % of samples within 60 ms,
    the 40 ms tolerance plus one frame of sampling skew) is unchanged.
- The plan and transcription status texts kept stray spaces from a service's error message,
  which the status property test found ("No plan could be made: ! "). The reason is now
  trimmed, and an empty reason falls back to the standard sentence.

After these fixes the full suite passed four runs in a row.

## Known limitations

Platform-specific:

- Render Workers run in their own process group so FFmpeg is stopped with them. Process
  groups are POSIX only. On Windows, OpenCut relies on stopping the worker process, and a
  child FFmpeg could outlive a crashed worker.
- MCP Credentials are stored in the OS keyring. Machines without one (headless Linux without
  a Secret Service, for example) need `OPENCUT_SECRET_STORE=memory`, and Credentials are then
  lost when OpenCut stops.
- Burned-in captions are drawn with libass and use system fonts (checked with Noto Sans).
  FFmpeg builds without libass cannot render captions, and the look depends on installed
  fonts.
- The tests that check for leftover FFmpeg processes read `/proc`, so they run on Linux only.
- The checkpoint ran on Linux only. macOS and Windows have not been tested.

General MVP limits:

- The service does not serve the built editor. The editor runs from its Vite development
  server, and the printed link has to be opened on the editor's port.
- No speech-to-text service and no remote AI service are bundled. Only the local placeholder
  transcription provider and the built-in `EducationEditPlanner` are available.
- Preview plays through media elements. WebCodecs playback is not implemented.
- The reframe crop is fixed for each Clip and does not animate. The subject tracker uses
  template matching and suits slow, smooth motion. Ranges where the subject is lost or leaves
  the safe zone are flagged on the timeline for review.
- Export speed changes are limited to 0.5× to 2×.
- Collaboration, direct social publishing, analytics, plugins, advanced compositing and
  mobile editing are out of scope for the MVP.
