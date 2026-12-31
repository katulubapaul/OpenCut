# Roadmap

OpenCut is an open source video editor for educational and technical content. This is
the plan for the features after 0.1.0, in the order they are built. Each one is its own
pull request with tests. Features that depend on another come after it; speech
recognition comes first because transcripts, captions, retake detection, recaps and
several others need it.

Status: ✅ done (merged), 🔧 in progress, ⬜ planned.

## 1. Foundations

- ✅ Speech recognition on this computer (whisper.cpp, about 40 languages)
- ✅ Screen recording with webcam and microphone
- ✅ Zoom and pan regions
- ✅ Annotations: arrows, boxes, circles, highlighter, spotlight, step badges
- 🔧 Caption files: export SRT and WebVTT, import them, burn captions in
- ⬜ Cleaner sound: noise reduction and a voice equalizer

## 2. Teaching and tutorials

- ⬜ Import slides from a PDF
- ⬜ Keystroke and click overlays
- ⬜ Code callouts with syntax colours and highlighted lines
- ⬜ Speed up dead time (no speech) automatically
- ⬜ Green screen (chroma key)
- ⬜ Brand kit: logo, colours, fonts, intro and outro
- ⬜ Automatic hiding of private information on screen (emails, passwords, keys)
- ⬜ Lesson templates, "Pause and try" cards and quiz cards
- ⬜ Maths equations (LaTeX)
- ⬜ Short vertical clips from the chapters of a long lecture
- ⬜ Export for course platforms: MP4 with captions, chapters and transcript
- ⬜ Slide-change detection in recorded lectures
- ⬜ Simple mode and a first-video guide
- ⬜ Karaoke-style and two-language captions
- ⬜ Automatic face blur for classroom recordings

## 3. Recording and scripting

- ⬜ Script and teleprompter
- ⬜ Retake detection
- ⬜ Live drawing while recording
- ⬜ Webcam background blur
- ⬜ Cursor cleanup: smoothing, size, hide when still
- ⬜ Punch-in recording of one sentence

## 4. Explaining

- ⬜ Typing animation for commands and code
- ⬜ Device frames: laptop, phone, browser window
- ⬜ Shapes and step-by-step diagrams
- ⬜ Countdown and lesson progress bar
- ⬜ Animated function graphs
- ⬜ Science overlays: ruler, angle, stopwatch; slow-motion replay
- ⬜ Sign-language interpreter window
- ⬜ Phrase replay at slower speed (language teaching)

## 5. Structure, reuse and output

- ⬜ Learning objectives and recap cards from the transcript
- ⬜ Course series: shared intro, outro and numbering
- ⬜ Shared library of logos, intros, music and sound effects
- ⬜ Bundled free music and sound effects
- ⬜ Thumbnail maker
- ⬜ Batch export of every version and preset
- ⬜ Faster exports with graphics hardware (NVENC, Quick Sync, AMF)
- ⬜ Small-file presets (480p, 720p) for low-bandwidth sharing
- ⬜ Offline lesson package: video, captions and a web page player for a USB stick
- ⬜ Audio-only lessons and podcast export
- ⬜ Lesson notes from the transcript and chapters
- ⬜ Chapter title cards from markers
- ⬜ Interactive web page export; H5P and SCORM export

## 6. Help that runs on this computer

- ⬜ Fit to a target length
- ⬜ Breath and mouth-click removal
- ⬜ Text-to-speech narration (offline voices)
- ⬜ Speaker labels
- ⬜ Search inside the video (spoken words and on-screen text)
- ⬜ Custom vocabulary for transcription
- ⬜ Caption translation

## 7. Accessibility, language and reliability

- ⬜ Caption quality checks: reading speed, length, contrast
- ⬜ Easy-to-read fonts (Atkinson Hyperlegible, OpenDyslexic)
- ⬜ Audio description track
- ⬜ The editor in other languages
- ⬜ Media rights tracker and attribution end card
- ⬜ Watermark
- ⬜ Multi-camera lectures synced by sound
- ⬜ Smooth editing of very long recordings
- ⬜ Review notes at timestamps
- ⬜ Project history and backups
- ⬜ Phone as a camera; pen and tablet drawing
- ⬜ Automatic updates, signed installers and a macOS package
