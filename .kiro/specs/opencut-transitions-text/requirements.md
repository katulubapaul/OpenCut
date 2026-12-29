# Requirements Document

## Introduction

This specification adds two groups of editing features to OpenCut: transitions between
clips, and text overlays that can be styled, placed on the video, and animated. Both must
look the same in the Preview and in the exported video. It builds on the MVP in
`.kiro/specs/opencut-ai-video-editor/` and keeps its rules: edits are non-destructive
commands that can be undone, every control works from the keyboard, and nothing leaves
the computer.

## Glossary

- **Cut**: The point where one Clip ends and the next Clip on the same Track begins, with
  no gap between them.
- **Transition**: A visual change from one Clip to the next across a Cut, or from black
  (or transparent) into a Clip, or from a Clip out to black (or transparent).
- **Transition Kind**: The named visual effect of a Transition, such as dissolve or wipe
  left.
- **Handle**: Source media beyond a Clip's in or out point. A Transition centred on a Cut
  needs Handles on both Clips.
- **Text Overlay**: A Clip on a graphic Track that draws styled text over the video for a
  time range.
- **Text Style**: The font, size, weight, colours, outline, shadow, background box,
  alignment, and spacing of a Text Overlay.
- **Text Animation**: How a Text Overlay changes over time: an In animation at its start,
  an Out animation at its end, an optional looping Emphasis animation in between, and
  optional Keyframes.
- **Keyframe**: A value of an animatable property (position, scale, rotation, opacity) at a
  time within a Clip, with an easing curve to the next Keyframe.
- **Easing**: The speed curve of an animation, such as linear, ease out, or bounce.
- **Title Preset**: A ready-made Text Style and Text Animation, such as a lower third.
- **Bundled Font**: A font file shipped with OpenCut and used by both the Preview and
  export, so text looks the same in both.
- **Parity**: The Preview and the exported video showing the same picture for the same
  Timeline time, within the tolerance defined in each requirement.

## Requirements

### Requirement 1: Transition Catalogue

**User Story:** As a Creator, I want many modern transitions to choose from, so that my
videos look polished.

#### Acceptance Criteria

1. THE OpenCut System SHALL offer these Transition Kinds, grouped as shown:
   - Fades: fade, fade fast, fade slow, fade through black, fade through white, fade
     through grey, dissolve, distance.
   - Wipes: wipe left, wipe right, wipe up, wipe down, and wipe from each corner (top left,
     top right, bottom left, bottom right).
   - Slides: slide, cover, and reveal, each left, right, up, and down.
   - Smooth: smooth left, smooth right, smooth up, smooth down.
   - Shapes: circle crop, rectangle crop, circle open, circle close, radial, vertical
     open, vertical close, horizontal open, horizontal close, and diagonal from each
     corner.
   - Slices and wind: horizontal slice left and right, vertical slice up and down, and wind
     in the same four directions.
   - Effects: pixelize, blur, squeeze horizontal, squeeze vertical, zoom in.
2. WHEN the Creator opens the transition picker, THE OpenCut System SHALL show each
   Transition Kind with its name and an animated preview thumbnail.
3. THE OpenCut System SHALL let the Creator search the catalogue by name and filter it by
   group.
4. THE OpenCut System SHALL keep a list of the Creator's recently used Transition Kinds at
   the top of the picker.

### Requirement 2: Adding and Editing Transitions

**User Story:** As a Creator, I want to drop a transition onto a cut and adjust it, so
that clips flow into each other.

#### Acceptance Criteria

1. WHEN the Creator drops a Transition Kind on a Cut, or selects a Cut and chooses a
   Transition Kind, THE OpenCut System SHALL add a Transition centred on that Cut with a
   default duration of 0.5 seconds.
2. THE OpenCut System SHALL let the Creator add a Transition at the start of a Clip (from
   black on the bottom video Track, from transparent on other Tracks) and at the end of a
   Clip (to black or transparent).
3. THE OpenCut System SHALL let the Creator change a Transition's Kind, duration, and
   Easing, and remove it.
4. THE OpenCut System SHALL keep the Timeline length unchanged when a Transition is added,
   changed, or removed.
5. IF the Clips on either side of a Cut lack the Handles a requested duration needs, THEN
   THE OpenCut System SHALL limit the duration to what the Handles allow and tell the
   Creator the largest possible duration.
6. THE OpenCut System SHALL show each Transition on the Timeline as a marker across its
   Cut whose width is its duration, and let the Creator change the duration by dragging
   the marker's edges.
7. WHEN an edit separates two Clips joined by a Transition (move, trim, delete, or range
   removal), THE OpenCut System SHALL remove that Transition as part of the same edit and
   announce the removal.
8. THE OpenCut System SHALL make adding, changing, and removing Transitions undoable
   commands.
9. THE OpenCut System SHALL let the Creator apply one Transition to every Cut on a Track in
   a single undoable edit.

### Requirement 3: Transition Audio

**User Story:** As a Creator, I want sound to blend across a transition, so that the cut is
not jarring.

#### Acceptance Criteria

1. WHEN a Transition joins two Clips that have sound, THE OpenCut System SHALL crossfade
   their sound over the Transition's duration by default.
2. THE OpenCut System SHALL let the Creator turn the crossfade off for a Transition.
3. WHEN a Transition fades a Clip in from or out to black, THE OpenCut System SHALL fade
   that Clip's sound in or out over the same duration.

### Requirement 4: Transition Parity and Performance

**User Story:** As a Creator, I want the Preview to show transitions the way they export,
so that there are no surprises.

#### Acceptance Criteria

1. THE OpenCut System SHALL render every Transition Kind in the Preview and in export from
   one definition of its visual effect.
2. FOR every Transition Kind at the start, middle, and end of its duration, THE exported
   frame SHALL match the Preview frame with a mean absolute difference of at most 3% of
   the pixel range, measured on test media.
3. WHILE playing a Transition, THE Preview SHALL keep audio and picture within the existing
   A/V tolerance and SHALL report dropped frames as it does for other playback.
4. IF the browser cannot draw a Transition Kind with full fidelity, THEN THE Preview SHALL
   draw a dissolve instead and show that the Preview is simplified, without changing the
   export.

### Requirement 5: Text Overlays

**User Story:** As a Creator, I want to put text over my video, so that I can add titles,
labels, and calls to action.

#### Acceptance Criteria

1. THE OpenCut System SHALL let the Creator add a Text Overlay at the playhead from the
   toolbar, with a default duration of 3 seconds, on a graphic Track above the video.
2. THE OpenCut System SHALL let the Creator edit the text of a Text Overlay, including
   multiple lines, by double-clicking it in the Preview or in a text field in the
   inspector.
3. THE OpenCut System SHALL let the Creator set the Text Style: Bundled Font, size, weight,
   italic, text colour, opacity, outline colour and width, shadow colour, offset, and blur,
   background box colour, padding, and corner radius, alignment, line spacing, and letter
   spacing.
4. THE OpenCut System SHALL let the Creator change when a Text Overlay starts and ends by
   moving and trimming it on the Timeline, like other Clips.
5. THE OpenCut System SHALL let the Creator copy a Text Overlay's style to other Text
   Overlays in one undoable edit.
6. THE OpenCut System SHALL make every Text Overlay change an undoable command.

### Requirement 6: Placing Overlays on the Preview

**User Story:** As a Creator, I want to move and resize text directly on the video, so that
I can place it precisely.

#### Acceptance Criteria

1. WHEN the Creator selects a Text Overlay or an image Clip on a graphic Track, THE Preview
   SHALL show a frame around it with handles to move, resize, and rotate it.
2. WHILE the Creator drags an overlay, THE Preview SHALL snap it to the canvas centre lines,
   edges, and Safe Zone edges, and show the guide it snapped to.
3. THE OpenCut System SHALL record the overlay's position, scale, and rotation as one
   undoable edit when the drag ends.
4. THE OpenCut System SHALL offer the same changes from the keyboard: arrow keys move the
   selected overlay by 1 pixel (10 with Shift), and the inspector has numeric fields for
   position, scale, and rotation.
5. THE OpenCut System SHALL let the Creator set an overlay's opacity.

### Requirement 7: Text Animation

**User Story:** As a Creator, I want my text to animate in and out, so that it feels
modern and catches attention.

#### Acceptance Criteria

1. THE OpenCut System SHALL offer these In animations, each with a matching Out animation:
   fade, slide up, slide down, slide left, slide right, pop, zoom in, zoom out, blur in,
   spin in, bounce, drop, wipe reveal, typewriter (letter by letter), word by word, and
   letters rise (letters appear one after another from below).
2. THE OpenCut System SHALL offer these looping Emphasis animations for the time between
   In and Out: pulse, float, wiggle, shake, glow, and blink.
3. THE OpenCut System SHALL let the Creator set the duration of the In and Out animations
   and the speed of an Emphasis animation.
4. THE OpenCut System SHALL let the Creator add Keyframes for position, scale, rotation, and
   opacity at the playhead, move and delete them, and choose each Keyframe's Easing from:
   linear, ease in, ease out, ease in-out, back, elastic, bounce, and step.
5. WHEN a Text Overlay has Keyframes and In, Out, or Emphasis animations, THE OpenCut System
   SHALL apply the animations on top of the Keyframed values.
6. THE OpenCut System SHALL show Keyframes as markers on the selected overlay's Clip in the
   Timeline.
7. THE OpenCut System SHALL let the Creator preview an animation from the inspector without
   moving the playhead.
8. THE OpenCut System SHALL also allow In, Out, Emphasis, and Keyframe animation on image
   Clips on graphic Tracks, such as logos.

### Requirement 8: Title Presets

**User Story:** As a Creator, I want ready-made title designs, so that I can add good
looking text quickly.

#### Acceptance Criteria

1. THE OpenCut System SHALL include Title Presets for at least: big title, lower third,
   subscribe call to action, chapter title, quote, highlighted keyword, and end card text.
2. WHEN the Creator applies a Title Preset, THE OpenCut System SHALL set the Text Style,
   position, and Text Animation in one undoable edit and keep the Creator's text.
3. THE OpenCut System SHALL place Title Presets inside the Safe Zone of the version's
   Aspect Ratio.
4. THE OpenCut System SHALL let the Creator save a Text Overlay's style and animation as a
   custom Title Preset for reuse in any Project.

### Requirement 9: Text Parity and Fonts

**User Story:** As a Creator, I want exported text to match what I saw while editing.

#### Acceptance Criteria

1. THE OpenCut System SHALL ship a set of Bundled Fonts under licences that allow
   redistribution, covering at least a clean sans serif, a bold display face, a condensed
   face, a serif, a handwriting face, and a monospace face, with Latin, Latin Extended,
   and common accented characters.
2. THE Preview and export SHALL use the same Bundled Font files for Text Overlays.
3. FOR any Text Overlay at any time in its duration, THE exported frame SHALL match the
   Preview frame within the region of the text with a mean absolute difference of at most
   4% of the pixel range, measured on test text.
4. THE OpenCut System SHALL compute every animated value with one function shared by the
   Preview and export, so that both see the same position, scale, rotation, opacity, and
   visible characters at each frame.
5. IF text uses characters that the chosen Bundled Font cannot draw, THEN THE OpenCut
   System SHALL warn the Creator before export and name the characters.

### Requirement 10: Accessibility and Compatibility

**User Story:** As a Creator using a keyboard or a screen reader, I want to use
transitions and text like everyone else.

#### Acceptance Criteria

1. THE transition picker, text inspector, and animation controls SHALL be operable by
   keyboard alone and SHALL pass the existing automated accessibility checks in both
   themes.
2. THE OpenCut System SHALL describe each Transition and Text Overlay to assistive
   technology, including its kind, duration, and animations.
3. WHEN a Project from an earlier version is opened, THE OpenCut System SHALL upgrade it to
   the new Project format without changing its Clips, and keep earlier snapshots
   restorable.
4. WHILE the operating system asks for reduced motion, THE editor's own interface
   animations (such as picker thumbnails) SHALL stay still until hovered or focused. This
   SHALL NOT change the Creator's video.
