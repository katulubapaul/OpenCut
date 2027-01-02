# OpenCut

OpenCut is an open source video editor for educational content. It is made for teachers,
lecturers, tutors and course creators who turn lessons, tutorials and explainers into
videos for YouTube, TikTok and Instagram.

OpenCut runs on your own computer. Your media files are never changed, and nothing is
uploaded unless you approve it.

![The OpenCut editor with a maths lesson: the media bin, the preview with a lower-third title, the timeline with chapter markers, and the Text tab](docs/screenshots/editor.png)

## Download

OpenCut 0.1.0 is the first release, for Windows and Linux (64-bit). Download it from the
[Releases page](https://github.com/katulubapaul/OpenCut/releases/latest). FFmpeg, which
OpenCut uses to read and write video, comes with every package, so there is nothing else
to install.

| System  | File                                     | How to install                                                                                      |
| ------- | ---------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Windows | `OpenCut-Setup-0.1.0-windows-x64.exe`    | Run it and follow the steps. OpenCut appears in the Start menu.                                     |
| Windows | `OpenCut-0.1.0-windows-x64-portable.zip` | No installation: unzip it anywhere and run `OpenCut.exe`.                                           |
| Linux   | `OpenCut-0.1.0-linux-x86_64.AppImage`    | Make it executable (`chmod +x OpenCut-0.1.0-linux-x86_64.AppImage`), then run it.                   |
| Linux   | `OpenCut-0.1.0-linux-amd64.deb`          | For Ubuntu and Debian: `sudo apt install ./OpenCut-0.1.0-linux-amd64.deb`, then start it from Apps. |

The packages are not signed yet. On Windows, SmartScreen says "Windows protected your PC"
the first time: click **More info**, then **Run anyway**. `SHA256SUMS.txt` on the release
page lists each file's checksum, so you can check your download.

## What OpenCut can do

**Projects**

- Projects are saved on your computer and saved automatically. Undo and redo work for
  every edit.
- If OpenCut closes unexpectedly, it offers to recover your work on the next start.
- Deleted projects go to the Trash, where you can restore them.

**Recording**

- Record the screen, a window or a browser tab for a tutorial, with your microphone, the
  computer's sound (Windows and Chrome) and your webcam. The webcam lands in a corner of
  the screen recording, or the bottom half of a vertical version.
- Record a voice-over straight onto the timeline.
- Import slides from a PDF (export it from PowerPoint, Keynote or Google Slides). Each
  page becomes a picture, and the pages are placed one after another at the playhead,
  for as many seconds each as you choose.

**Editing**

- A timeline with video, audio, caption and graphics tracks: split, trim, duplicate,
  move, ripple delete and snapping, with keyboard shortcuts for all of them.
- Clip speed from 25% to 400% (the voice keeps its pitch), and freeze frames.
- Speed up pauses: the parts of a transcribed lesson where nobody speaks (typing,
  waiting for a program) play 2 to 4 times faster, so viewers still see what happens.
- Timeline markers that you can name and colour, then copy as YouTube chapters.
- 58 transitions (fades, wipes, slides, zooms and more), each with its length
  and easing, and with a crossfade for the sound.

**Text and graphics**

- Titles and text with fonts, outline, shadow and background box, plus ready-made title
  presets such as Lower third, Chapter title, Highlighted keyword and End card. You can
  save your own presets.
- Animations (in, out and looping emphasis) and keyframes for position, size, rotation
  and opacity.
- Annotations to point at things: arrows that draw themselves, boxes, circles,
  highlighter marks, spotlights and numbered step badges, with fades.
- Keyboard shortcuts shown as key caps (press the keys to fill them in, such as
  Ctrl + Shift + P), and click ripples that show where you clicked in a tutorial.
- Lesson cards that pause the lesson: "Pause and try" with a countdown, quizzes that show
  the right answer at the end, and lists of learning goals or a recap. A lesson template
  adds goals before the lesson, and a recap and a quiz after it.
- Maths equations written in LaTeX (fractions, roots, sums, integrals, aligned steps),
  typeset on your computer into a sharp picture at the playhead, and editable later.
- Code callouts for programming lessons: paste code and it is shown with syntax colours
  (Python, JavaScript, TypeScript, Java, C, C++, C#, Go, Rust, HTML, CSS, SQL, shell and
  JSON), line numbers, and the lines you are talking about highlighted.
- Zoom and pan into part of the picture, so small text, code or menus in a screen
  recording can be read. It eases in and out smoothly.
- Blur, to hide a face, a name or a screen, and **find private information** in a screen
  recording: OpenCut reads the text on screen on your computer and finds email addresses,
  API keys and tokens, passwords, and card and phone numbers, then blurs the ones you pick.
- Colour correction: brightness, contrast, saturation and temperature.
- Green screen: the green or blue backdrop behind you becomes see-through, so a slide or
  any video on the track below shows behind you. Pick the backdrop colour straight from
  the Preview, and the green glow on hair and shoulders is taken out.

**Sound**

- Volume up to 400%, mute, and fades in and out for each clip.
- Cleaner sound for laptop and classroom microphones: less background noise (fans, air
  conditioning, hiss), no electrical hum, and a clearer voice. The original file is never
  changed.
- Ducking, which lowers music while someone speaks, and loudness levelling, which makes
  clips equally loud.

**Brand kit**

- Keep your logo, colours, fonts, intro and outro in a brand kit on your computer, and
  apply it to any lesson in one go: the intro before it, the outro after it, the logo in
  a corner, and titles in your fonts and colours.

**Versions for each platform**

- Make horizontal (16:9), vertical (9:16), square (1:1) and portrait (4:5) versions of
  the same edit. Each version stays editable on its own.
- Safe zones show where YouTube, TikTok and Instagram cover the picture with their
  buttons.
- Layout templates, such as split screen and fill, and reframing that follows a person
  or object so they stay in a vertical frame.

**Export**

- Presets for YouTube (1080p and 4K), TikTok, Instagram square and Instagram portrait,
  all MP4 (H.264 video, AAC audio). Exports run in the background while you keep
  editing.
- Save the frame at the playhead as a PNG picture, for a thumbnail or a slide.
- Chapters as shorts: each chapter of a long lecture (from its markers) exported as a video
  of its own, for TikTok, Reels and YouTube Shorts from a vertical version.

**AI help, only when you allow it**

- Caption files: save captions as SRT or WebVTT for YouTube, Vimeo or a course platform,
  import SRT and WebVTT files, and export with captions burned into the picture or left
  out for a separate file.
- Speech recognition on your computer (Whisper), in about 40 languages including
  English, French, Spanish, Swahili, Arabic and Hindi. Nothing is uploaded.
- Transcripts that you can edit by word, captions made from them, and edit plans (cut
  pauses and filler words, add chapters and titles) from a built-in education planner
  that runs on your computer. Each proposed change waits for your approval.
- Tools from MCP servers, a standard way to connect outside tools to an app. Each
  server stays off until you allow it, and risky calls wait for your approval.
- Before anything leaves your computer, OpenCut shows exactly what will be sent and
  where.

## How to use OpenCut

### 1. Create a project

Start OpenCut, type a name under **Project name** and click **Create project**. A new
project starts with an empty 16:9 timeline. Your recent projects are listed below, and
**Trash** holds the ones you deleted.

![The Projects screen](docs/screenshots/projects.png)

### 2. Add your media

In the media bin on the left, click **Browse for media…** and tick your files, or paste
full file paths into **Files to import** and click **Import**. OpenCut reads video
(MP4, MOV, WebM, MKV with H.264, HEVC, VP8, VP9 or AV1), audio (WAV, MP3, M4A, AAC, Ogg,
FLAC) and pictures (PNG, JPEG, WebP). It makes a preview copy and a waveform in the background. Click **Add** next to a
file to place it on the timeline at the playhead.

By default you can import from your home folder (on Windows, `C:\Users\<you>`). To use
other folders or drives, see [Settings](#settings).

### 3. Record your screen (optional)

Open the **Record** tab. Tick **Camera**, **Microphone** and **Computer sound** as you
need, then click **Record screen at …**. Choose the screen or window to record (in the
desktop app, from a short list; in a browser, in its own picker). After a 3-second
countdown, OpenCut records until you click **Stop and add**, or until you stop sharing.
Press `Escape` to throw the recording away.

The screen recording is placed at the playhead and the webcam on a new track above it, in
the bottom-right corner. Both are ordinary clips: move, trim or resize them, or pick
another layout in the **Layout** tab. The files are kept with the project.

### 4. Edit on the timeline

Click the ruler to move the playhead, drag clips to move them, and drag their edges to
trim them. The tabs on the right work on the selected clip or at the playhead. Click
**Keyboard shortcuts** in the top bar for the full list. The main ones are:

| Key                   | Action                                  |
| --------------------- | --------------------------------------- |
| `K`                   | Play or pause                           |
| `←` / `→`             | One frame back or forward               |
| `Shift+←` / `Shift+→` | One second back or forward              |
| `S`                   | Split at the playhead                   |
| `[` / `]`             | Trim the clip's start or end to here    |
| `Delete`              | Delete the selected clips               |
| `Ctrl+D`              | Duplicate the selected clips            |
| `Alt+←` / `Alt+→`     | Move the selected clips one frame       |
| `T`                   | Add text at the playhead                |
| `M`                   | Add a marker at the playhead            |
| `Shift+M`             | Go to the next marker                   |
| `=` / `-`             | Zoom the timeline in or out             |
| `N`                   | Turn snapping on or off                 |
| `Ctrl+Z` / `Ctrl+Y`   | Undo or redo                            |
| `Ctrl+S`              | Save now (OpenCut also saves by itself) |

### 5. Add titles and text

Open the **Text** tab and click **Add text at playhead**. Type your text, then choose a
font, size, colours, outline, shadow and background box, or click a title preset such as
**Lower third**. Drag the text in the preview to place it. In the same tab you can add
in, out and emphasis animations, or keyframes.

### 6. Transcribe and add captions

Open the **Transcript** tab and click **Transcribe <file>…** next to a video or audio
file. Choose the **Spoken language** and click **Review what will be sent**. With
**Speech recognition on this computer (Whisper)**, OpenCut says that the audio stays on
your computer; click **Transcribe**. A minute of speech takes a few seconds on a recent
laptop.

The transcript appears word by word. Click a word to jump there. Select words with
`Shift+→` and press `Delete` to propose cutting them from the video; nothing changes
until you approve. Then open the **Captions** tab and click **Generate captions**. Click
a caption on the timeline to edit its text, timing and style.

Under **Caption files** in the same tab, click **.srt** or **.vtt** to save a caption
track as a file, for example to upload to YouTube or a course platform. To use captions
made elsewhere, choose the track under **Import onto** and pick a file under **Import a
caption file**. OpenCut asks before it replaces captions already there.

With a transcript, the **AI plan** tab can propose edits, for example "remove pauses and
filler words" or "add chapters".

### 7. Work on sound and picture

- **Audio** tab: the clip's volume, mute and fades. Under **Clean up sound**, choose how
  much to reduce **Background noise**, whether to remove **Electrical hum** (50 Hz in most
  of the world, 60 Hz in the Americas), and **Clearer voice**, then click **Clean up
  sound**. OpenCut makes a cleaned copy and uses it in every clip of that file; undo
  brings back the original. **Level volume** makes the clip
  match a standard loudness. Under **Ducking**, mark a track as music and set how far it
  drops while someone speaks.
- **Voice-over** (in the Audio tab): click **Record at …** and speak while the video
  plays. The recording lands on a free audio track where you started.
- **Clip** tab: speed, **Freeze frame at …** to hold the current frame, and colour.
- **Annotate** tab: click **Arrow**, **Box**, **Circle**, **Highlight**, **Spotlight**
  or **Step number** to add one at the playhead. Drag its round handles (or the shape) on
  the paused Preview, then pick a colour, a line width, the step's number, and whether it
  fades in and out. Step numbers count up by themselves.
- **Zoom** tab: **Add zoom at playhead**, then drag the box on the Preview onto the part
  to show, and pick how far (150%, 200%, 300% or any value up to 400%) and how long it
  eases in and out. It zooms the main video, not captions, titles or a webcam above it.
  While the zoom is selected, the paused Preview shows the whole picture with the box;
  play, or select another clip, to see the zoom.
- **Blur** tab: **Add blur at playhead**, then set its shape, area and strength.
- **Transitions** tab: pick a cut between two clips, then a transition, its length and
  easing. You can also drag a transition onto a cut on the timeline.
- **Markers** tab: name your markers. **Copy chapters** copies them in the format
  YouTube uses for chapters in a video description.

### 8. Make a version for TikTok or Instagram

Open the **Layout** tab, choose the **Shape of the new version** and click **Make
vertical version** (or square or portrait). OpenCut copies your edit; the original stays
as it is. The dashed box and shaded areas in the preview show the platform's safe zone.
Pick a **Layout template** to arrange the clips, or mark the subject of a clip so that
OpenCut keeps it in the frame. Switch between versions with **Edit this version**.

![A vertical TikTok version with its safe zone](docs/screenshots/layout.png)

### 9. Export

Open the **Export** tab, choose the version and a preset, and check the size, length and
destination. When the video has captions, **Burn captions into the video** decides whether
they are part of the picture; turn it off when you upload a caption file separately, so
viewers can turn captions on and off. Click **Export YouTube video** (the button names the preset). You can keep
editing while it renders. When it is finished, **Download** saves a copy where you want
it and **Play here** plays it. To save one frame as a picture, move the playhead and
click **Save frame as PNG**.

![The Export tab with the YouTube preset and Save this frame](docs/screenshots/export.png)

Exports are saved in OpenCut's projects folder, `~/.opencut/projects/<project>/renders`
(on Windows, `C:\Users\<you>\.opencut\...`). The exact path is shown before you export.
(In this screenshot, the destination was changed to show a Windows path.)

## Known limitations

- **Speech recognition is new and not in 0.1.0 yet.** It comes with the next release;
  until then, run OpenCut from the source code to use it (see below).
- Speech recognition uses Whisper's "base" model, which is fast but makes some mistakes,
  more so with accents, noise and technical words. Check transcripts before you publish
  captions. You can use a larger, more accurate model (see [Settings](#settings)).
- The packages are not signed (see [Download](#download)).
- Packages are for 64-bit Windows 10 or later and 64-bit Linux (speech recognition needs
  Ubuntu 22.04, Debian 12 or newer). There is no macOS package, and running from the
  source code on macOS has not been tested.
- Exports are MP4 (H.264 and AAC) only.

## Run from the source code

You need [Node.js](https://nodejs.org) 22 or newer and [FFmpeg](https://ffmpeg.org) 7 or
newer, with `ffmpeg` and `ffprobe` on your `PATH`.

```sh
npm install
npm run build:app
npm start
```

`npm start` prints a link such as `http://127.0.0.1:52817/#session=...`. Open it in your
browser. The link includes a one-time session key, so copy all of it. Each start prints a
new one. Stop OpenCut with `Ctrl+C`.

To run the desktop app from the source instead, use `npm run desktop`.

For speech recognition, download whisper.cpp and its models once (use `win` instead of
`linux` on Windows), then point OpenCut at them before `npm start`:

```sh
node apps/desktop/scripts/fetch-whisper.mjs linux
export OPENCUT_WHISPER_PATH="$PWD/apps/desktop/vendor/whisper/linux/whisper-cli"
export OPENCUT_WHISPER_MODEL="$PWD/apps/desktop/vendor/whisper/linux/ggml-base-q5_1.bin"
export OPENCUT_WHISPER_VAD_MODEL="$PWD/apps/desktop/vendor/whisper/linux/ggml-silero-v6.2.0.bin"
```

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

## Settings

Settings are environment variables. They work for the desktop app and for `npm start`.

| Variable                                      | What it does                                                                                        |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `OPENCUT_MEDIA_ROOTS`                         | Folders you may import from (separated by `;` on Windows, `:` elsewhere). Default your home folder. |
| `OPENCUT_DATA_ROOT`                           | Where projects and exports are saved. Default `~/.opencut`.                                         |
| `OPENCUT_PORT`                                | Fixed port instead of a random free one (`npm start` only).                                         |
| `OPENCUT_FFMPEG_PATH`, `OPENCUT_FFPROBE_PATH` | Full paths to FFmpeg and FFprobe, instead of the bundled ones or those on `PATH`.                   |
| `OPENCUT_SECRET_STORE=memory`                 | Keep MCP credentials in memory when the computer has no keyring.                                    |
| `OPENCUT_WHISPER_MODEL`                       | A different Whisper model file, for example `ggml-small.bin` for more accurate transcripts.         |
| `OPENCUT_WHISPER_PATH`                        | The `whisper-cli` program, when running from the source code (the packages include it).             |
| `OPENCUT_WHISPER_VAD_MODEL`                   | A Silero voice activity model, which skips silence (included in the packages).                      |
| `OPENCUT_TRANSCRIPTION_PROVIDER=fake`         | Turn on a placeholder transcription service, for trying the transcript and captions.                |
| `OPENCUT_AI_PROVIDER=fake`                    | Add a scripted test planner next to the built-in education planner.                                 |

To let the Windows desktop app import from another drive, run this once in PowerShell,
then restart OpenCut:

```powershell
setx OPENCUT_MEDIA_ROOTS "C:\Users\<you>;D:\Lessons"
```

On Linux, set the variable before starting the app, for example
`OPENCUT_MEDIA_ROOTS="$HOME:/media/lessons" ./OpenCut-0.1.0-linux-x86_64.AppImage`.

OpenCut follows your system's light or dark setting. The sun and moon button in the top
bar switches the theme.

## Develop

```sh
npm run format:check && npm run lint && npm run typecheck && npm test
```

See [docs/mvp-checkpoint.md](docs/mvp-checkpoint.md) and
[docs/transitions-text-checkpoint.md](docs/transitions-text-checkpoint.md) for test
requirements and results, and [apps/desktop/README.md](apps/desktop/README.md) for the
desktop app and how releases are built.

## Licence

OpenCut is released under the [MIT License](LICENSE), with two exceptions:

- `packages/transitions-gl` holds ports of FFmpeg's transition code and is under the
  GNU Lesser General Public License 2.1 or later, like FFmpeg (see its `LICENSE` file).
  Changes to that package must stay under the LGPL; the rest of OpenCut is not affected.
- The fonts in `packages/fonts/files` are under the SIL Open Font License 1.1; each
  font's licence is next to it.

The desktop packages include FFmpeg 8.1 from
[BtbN/FFmpeg-Builds](https://github.com/BtbN/FFmpeg-Builds), under the GNU General Public
License version 3. OpenCut runs it as a separate program. Its licence and where to get its
source are in the app's `resources/ffmpeg` folder (`FFMPEG-LICENSE.txt`,
`FFMPEG-SOURCE.txt`), and each release also has the FFmpeg source code attached.
When you run OpenCut from the source code, it uses the FFmpeg installed on your computer.

Sound clean-up uses the "conjoined-burgers" RNNoise model from
[GregorR/rnnoise-models](https://github.com/GregorR/rnnoise-models), which its authors
say is not subject to copyright.

Finding private information on screen uses [tesseract.js](https://github.com/naptha/tesseract.js)
(Tesseract OCR built for WebAssembly) and Tesseract's English model from
[@tesseract.js-data/eng](https://www.npmjs.com/package/@tesseract.js-data/eng), under the
Apache License 2.0.

Maths equations are typeset by [MathJax](https://www.mathjax.org/) with its New Computer
Modern font, under the Apache License 2.0.

Speech recognition uses [whisper.cpp](https://github.com/ggml-org/whisper.cpp), OpenAI's
Whisper base model and the Silero voice activity detector, all under the MIT License.
Their notices are in the app's `resources/whisper` folder.
