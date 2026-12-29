# Transitions and Text: Final Checkpoint

This records the final checkpoint (task 6.1) of the spec in
`.kiro/specs/opencut-transitions-text/`: how to check the work, the results of the
checkpoint run, and the known limitations.

## How to check

```sh
npm run format:check && npm run lint && npm run typecheck && npm test
```

`npm test` runs the unit tests and then the browser tests. Browser tests need Chromium,
either through `OPENCUT_CHROMIUM_PATH` or Playwright's own; tests that need FFmpeg skip
themselves when it is missing. They include:

- the parity tests;
- keyboard-only workflows with axe-core in both themes.

The full export check is slow, so it runs only when asked for:

```sh
OPENCUT_CHECKPOINT=1 npx vitest run workers/render-worker/src/checkpoint.test.ts
```

## Results

All results below come from one run on Linux with FFmpeg 7.0.2 and Chromium headless
shell 1232.

| Check                                                                                                                        | Result                                     |
| ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Format, lint, typecheck                                                                                                      | Pass                                       |
| Unit tests                                                                                                                   | 830 pass                                   |
| Browser tests                                                                                                                | 21 pass                                    |
| Transition parity: every Transition Kind at 0%, 50% and 100%, Preview against export (limit 3%)                              | Largest mean difference 0.38%              |
| Text parity: the 7 Title Presets and 7 more samples at 4 times each, 1080p (limit 4% in the text region)                     | Largest 1.73%                              |
| Overlays drawn by the Render Worker against the Preview's own frames                                                         | About 0.2%                                 |
| Checkpoint export, 16:9 (YouTube preset): all 58 Transition Kinds in a row, all 7 Title Presets above them, sound crossfades | 1920x1080, 35.4 s, 52 MB, rendered in 44 s |
| Checkpoint export, 9:16 (TikTok preset): the same                                                                            | 1080x1920, 35.4 s, 33 MB, rendered in 37 s |

The checkpoint exports also check that:

- each Transition's middle frame shows a picture, except for the kinds that pass through
  black at their midpoint by design (fade through black, circle crop, rectangle crop);
- the output passes the Render Worker's own checks: codecs, size and duration.

### Found and fixed at the checkpoint

**Exports of long Timelines ran out of memory.** FFmpeg opens every input of a filter
graph at once and buffers frames for each. At 1080p this cost about 85 MB per Clip and
280 MB per Transition. The 58-Transition export reached 15 GB and was killed.

This also affected exports before this spec: a 10-minute lesson with 100 cuts would have
needed about 8 GB.

The fix:

- Exports with more than 12 picture inputs are rendered in parts of whole seconds, never
  splitting a Transition.
- The parts are joined without re-encoding, and the sound is rendered once for the whole
  Timeline.
- The same export now peaks at 1.5 GB and takes about the same time.
- A test renders one project both ways and finds every frame equal within encoding noise,
  and the sound the same.

## Known limitations

- **Animated video overlays.** A video on a graphics Track can have an opacity, but an
  animated one is refused before export, with a message. Pictures and Text Overlays
  animate in export.
- **Opacity Keyframes.** When opacity has Keyframes, the Placement field and the Preview
  handles change the Clip's own opacity, which the Keyframes then override. Position,
  size and rotation set a Keyframe at the playhead instead.
- **Plain text and captions.** These are drawn by the caption renderer (libass), so their
  Transitions are not exported. Text Overlays, which have a Text Style, are drawn by the
  Render Worker and export their Transitions. Editing a plain text in the Text tab turns
  it into a Text Overlay.
- **Picker thumbnails** play only while hovered or focused. The rest of the time they show
  a still frame, which also honours reduced motion.
- **Editing text from the Preview.** Double-clicking text, or pressing Enter on its frame,
  opens the Text tab with the text field focused; there is no editing on the picture
  itself. The handles are hidden during playback and in full screen.
- **Keyframe markers** on the Timeline are for display. Keyframes are moved and edited in
  the Animation list.
- **Saved Title Presets** are kept in the browser's storage, so they are shared by every
  Project in that browser but not between browsers or computers.
- **Missing characters.** The pre-export check covers Text Overlays only, because they are
  the only text that uses the Bundled Fonts.
- **Without WebGL2**, the Preview shows Transitions as dissolves and says so. The export is
  not affected.
- **Very short Clips.** Parts are whole seconds long, so a second holding more than 12
  very short Clips still renders as one part with all of them.
- **Command length on Windows.** Transitions with an Easing other than linear add about
  1,700 characters each to the FFmpeg command, and Windows limits a command to about
  32,000 characters. Rendering in parts keeps each command small for long Timelines. A
  single second with many eased Transitions could still reach the limit.
- **Timing-sensitive tests.** Two tests passed every time on their own but each failed
  once during a full parallel run on a loaded machine:
  - the MCP failure-atomicity property test ran past its time limit (it takes about 10 s
    alone);
  - the Preview's sound and picture sync browser test failed once, then passed three
    full browser runs in a row.
