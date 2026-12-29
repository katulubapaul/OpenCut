# Implementation Plan

## Overview

Build the shared definitions first (catalogue, motion, text layout, fonts), then the
model and commands, then the Preview and export for transitions, then text overlays and
animation, then the editor screens, and finish with parity tests. Each task ends with
format, lint, typecheck, and tests passing.

## Tasks

### 1. Shared Definitions

- [x] 1.1 Create `packages/transitions` with the Transition catalogue (kind, group, name,
  `xfade` name), Cut detection, and Handle and duration limits.
  - _Requirements: 1.1, 2.1, 2.5_

- [x] 1.2 Create `packages/motion` with easing functions, In, Out, and Emphasis presets,
  Keyframe interpolation, and the deterministic evaluator.
  - _Requirements: 7.1, 7.2, 7.3, 7.4, 7.5, 9.4_

- [x] 1.3 PBT: the evaluator is deterministic, continuous at Keyframes, and meets the
  rest state at In and Out boundaries.
  - _Requirements: 7.4, 7.5, 9.4_

- [x] 1.4 Create `packages/fonts` with the Bundled Fonts, licences, metadata, and glyph
  coverage, and serve them from the Local Service.
  - _Requirements: 9.1, 9.2, 9.5_

- [x] 1.5 Create `packages/text-render` with text layout and Canvas 2D drawing of styles
  and per-letter and per-word visibility.
  - _Requirements: 5.3, 7.1, 9.2_

### 2. Model and Commands

- [x] 2.1 Add Transitions, Text Style, opacity, and animation to the Project format as
  optional fields, so earlier snapshots load and restore unchanged, with validation rules.
  - _Requirements: 10.3_

- [x] 2.2 Add `set_transition`, `remove_transition`, and `apply_transition_to_track`, and
  remove broken Transitions in move, trim, delete, and range removal.
  - _Requirements: 2.1, 2.2, 2.3, 2.4, 2.5, 2.7, 2.8, 2.9, 3.2_

- [x] 2.3 Add `set_clip_transform`, `update_text`, `set_clip_animation`, and
  `apply_title_preset`, with Title Presets placed in the Safe Zone.
  - _Requirements: 5.1, 5.2, 5.3, 5.5, 5.6, 6.3, 6.5, 7.4, 8.1, 8.2, 8.3_

- [x] 2.4 PBT: Transitions never change Clip positions or Timeline length, never need
  media beyond the Clips' sources, and never outlive their Clips.
  - _Requirements: 2.4, 2.5, 2.7_

### 3. Transitions in Preview and Export

- [x] 3.1 Port each `xfade` transition to a WebGL2 shader, add the Preview's transition
  compositing stage, keep both Clips live during a Transition, and fall back to dissolve
  without WebGL2.
  - _Requirements: 4.1, 4.3, 4.4_

- [x] 3.2 Compile Transitions to `xfade` chains, and sound to `acrossfade` and `afade`, in
  the Render Graph.
  - _Requirements: 3.1, 3.2, 3.3, 4.1_

- [x] 3.3 Parity tests for every Transition Kind at 0%, 50%, and 100%.
  - _Requirements: 4.2_

### 4. Text Overlays in Preview and Export

- [x] 4.1 Draw Text Overlays and animated image overlays in the Preview with
  `text-render` and `motion`.
  - _Requirements: 5.1, 6.5, 7.1, 7.2, 7.5, 7.8_

- [x] 4.2 Draw overlay frames in the Render Worker with `@napi-rs/canvas`, pipe them to
  FFmpeg, and composite them; hold frames that do not change. Include Transitions of Text
  Overlays, which the Render Graph does not draw yet.
  - _Requirements: 9.2, 9.4_

- [x] 4.3 Warn about characters the chosen font cannot draw before export.
  - _Requirements: 9.5_

- [x] 4.4 Parity tests for sample Text Overlays and animations.
  - _Requirements: 9.3_

### 5. Editor

- [x] 5.1 Transitions tab: grouped, searchable picker with animated thumbnails and recent
  kinds. Drop on a Cut, Timeline transition markers with draggable edges, and duration,
  Easing, and crossfade controls.
  - _Requirements: 1.2, 1.3, 1.4, 2.1, 2.3, 2.6, 2.9, 3.2, 10.4_

- [x] 5.2 Text tab: add text, the text field, style controls, Title Presets, saving custom
  presets, and copying a style.
  - _Requirements: 5.1, 5.2, 5.3, 5.5, 8.1, 8.2, 8.4_

- [x] 5.3 Preview handles for move, resize, and rotate, with snapping guides, keyboard
  nudges, and numeric fields.
  - _Requirements: 6.1, 6.2, 6.3, 6.4_

- [x] 5.4 Animation controls: In, Out, and Emphasis pickers, durations, Keyframes at the
  playhead, Keyframe markers, and previewing an animation from the inspector.
  - _Requirements: 7.3, 7.4, 7.6, 7.7_

- [x] 5.5 Accessibility: keyboard-only browser tests and axe in both themes for the new
  tabs, the picker, and the handles. Add assistive descriptions of Transitions and
  overlays.
  - _Requirements: 10.1, 10.2_

### 6. Checkpoint

- [ ] 6.1 Final checkpoint: format, lint, typecheck, all tests, parity tests, and an export
  with every Transition Kind and Title Preset in both Aspect Ratios. Record limitations.
  - _Requirements: all_
