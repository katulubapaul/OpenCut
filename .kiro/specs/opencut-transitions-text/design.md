# Design Document

## Overview

Transitions and animated text overlays are added to the Timeline model, the Preview, and
export. The hard part is parity: the Preview draws in the browser, while export runs
FFmpeg in a Render Worker. Each feature therefore has exactly one definition that both
sides use, and parity is checked by tests that compare exported frames with Preview frames.

### Goals

- About 60 Transition Kinds with matching Preview and export.
- Text Overlays with rich styles, placed and transformed directly on the Preview.
- In, Out, Emphasis, and Keyframe animation for text and image overlays.
- Title Presets, including custom ones.
- No new network access, and every edit an undoable command.

### Non-Goals

- Transitions between Clips on different Tracks (only within a Track).
- 3D transitions, custom shader upload, or transition plugins.
- Animated effects on video Clips other than Transitions (later phase).
- Rich text with mixed styles inside one Text Overlay (later phase).

## Key Decisions

### Transitions use FFmpeg's xfade names, with WebGL ports for the Preview

FFmpeg 7's `xfade` filter provides every Transition Kind in Requirement 1. Export uses it
directly. The Preview ports each `xfade` transition's per-pixel formula to a WebGL2
fragment shader. The formulas are short and public (`libavfilter/vf_xfade.c`), so the
Preview computes the same pixel values instead of an approximation.

`packages/transitions` holds the catalogue: kind, group, display name, `xfade` name, and
shader source. The catalogue is the single definition from Requirement 4.1. A parity
test checks that every catalogue entry has both an `xfade` name and a shader.

Alternatives considered:
- *Canvas 2D clip paths:* cheap for wipes and slides, but cannot express dissolve,
  pixelize, blur, or wind, and is hard to match exactly.
- *Rendering transitions in the browser for export:* would make export depend on an open
  editor tab.

Without WebGL2, the Preview draws a dissolve and says so (Requirement 4.4).

### Transitions are centred on a Cut and use Handles

A Transition between Clip A and Clip B is centred on their Cut. For a duration `d`, A keeps
playing `d/2` past its out point and B starts `d/2` before its in point, using Handles.
Clip positions and the Timeline length do not change (Requirement 2.4). The largest
allowed `d` is `2 × min(A's tail handle, B's head handle)`, also limited by half of each
Clip's length so that two Transitions on one Clip never overlap.

Fades from or to black and transparent use only the Clip's own frames and need no
Handles.

### Text is drawn by one Canvas 2D renderer in both places

Text Overlays need rounded background boxes, blurred shadows, outlines, and per-letter
animation. The current caption path (ASS through libass) cannot draw all of these, and
two separate text engines would never match exactly.

`packages/text-render` draws a Text Overlay for a given time onto any object that
implements the Canvas 2D API:
- the Preview uses the browser canvas;
- the Render Worker uses `@napi-rs/canvas`, a Skia-based canvas with prebuilt binaries for
  Windows, macOS, and Linux and no system dependencies.

Both load the same Bundled Font files. The Render Worker draws each overlay frame as RGBA
and pipes the frames to FFmpeg as a `rawvideo` input, which is then composited with
`overlay`. Frames are only drawn while an overlay is visible, and identical consecutive
frames, such as text that is not animating, are sent once and then held with `tpad`.

Captions keep the existing ASS path.

Alternatives considered:
- *ASS for everything:* no rounded boxes, limited per-letter animation, and different
  line breaking from the browser.
- *Pre-rendering overlays in the editor and uploading them:* slow, and export would
  depend on the browser.

### One motion evaluator

`packages/motion` evaluates a Clip's animation at a time. It returns transform (x, y,
scale, rotation), opacity, blur, and visible text range (characters or words). It holds
the easing functions, In, Out, and Emphasis presets, and Keyframe interpolation. The
Preview and the Render Worker call the same function for every frame (Requirement 9.4).
The evaluator is pure and deterministic: no clocks and no randomness. Wiggle and shake
use a seeded noise function.

### Fonts are bundled

`packages/fonts` ships OFL or Apache licensed fonts with their licences:
- Inter (sans serif)
- Montserrat (bold display)
- Bebas Neue (condensed display)
- Merriweather (serif)
- Caveat (handwriting)
- JetBrains Mono (monospace)

The Local Service serves them as static files to the editor (same origin, so they fit the
existing Content Security Policy). The Render Worker reads them from disk. A glyph
coverage check uses the font files' character maps (Requirement 9.5).

## Data Model Changes

Every new field is optional, the convention the Project format already uses for
additions (variant names, reframing). Snapshots saved before these features exist parse
and validate unchanged, and parsing adds nothing to them, so earlier snapshots stay
restorable byte for byte (Requirement 10.3). Readers use `transitionsOf`, `clipOpacity`,
and `clipAnimation` from Timeline Core for the defaults (no Transitions, opacity 1, no
animation).

This was chosen over bumping the contract schema version to 2. That version is shared by
every request, response, and stored record, so bumping it would have changed far more
than the Project format, and an explicit upgrade step adds nothing while all changes are
additions. A version bump stays the right tool for a change that is not additive.

The schemas are in `packages/contracts/src/overlays.ts`.

```ts
type EasingV1 = "linear" | "ease_in" | "ease_out" | "ease_in_out" | "back" | "elastic"
  | "bounce" | "step";

interface TransitionV1 {
  id: string;
  kind: TransitionKind;            // catalogue id, e.g. "wipe_left"
  fromClipId: string | null;       // null: fade in from black or transparent
  toClipId: string | null;         // null: fade out to black or transparent
  durationUs: number;
  easing: EasingV1;
  audioCrossfade: boolean;
}

interface TrackV1 { /* existing fields */ transitions: TransitionV1[]; }

interface TextStyleV1 {
  fontFamily: BundledFontId; fontSizePx: number; fontWeight: 400 | 500 | 600 | 700 | 800 | 900;
  italic: boolean; color: string; opacity: number;
  outline: { color: string; widthPx: number } | null;
  shadow: { color: string; offsetX: number; offsetY: number; blurPx: number } | null;
  box: { color: string; paddingPx: number; radiusPx: number } | null;
  align: "left" | "center" | "right"; lineHeight: number; letterSpacingPx: number;
}

interface KeyframeV1 {
  atUs: number;                    // from the Clip's start
  property: "x" | "y" | "scale" | "rotation" | "opacity";
  value: number;
  easing: EasingV1;                // towards the next Keyframe of the same property
}

interface ClipAnimationV1 {
  in: { preset: TextInPreset; durationUs: number; easing: EasingV1 } | null;
  out: { preset: TextOutPreset; durationUs: number; easing: EasingV1 } | null;
  emphasis: { preset: EmphasisPreset; periodUs: number; strength: number } | null;
  keyframes: KeyframeV1[];
}
```

- `ClipV1` gains optional `opacity` (default 1) and optional `animation`.
- `TrackV1` gains optional `transitions`.
- Generated content of type `text` gains optional `textStyle: TextStyleV1` (its existing
  `style` stays, for text made earlier). Captions keep `CaptionStyle`.

### New commands

| Command | Effect |
| --- | --- |
| `set_transition` | Adds or replaces the Transition at a Cut or Clip edge, with the duration limited by Handles. |
| `remove_transition` | Removes one Transition. |
| `apply_transition_to_track` | Sets the same Transition on every Cut of a Track. |
| `set_clip_transform` | Sets the position, scale, rotation and opacity of an overlay. |
| `update_text` | Sets the text and Text Style of a Text Overlay. |
| `set_clip_animation` | Sets In, Out, Emphasis, and Keyframes. |
| `apply_title_preset` | Sets style, transform, and animation together. |

Existing commands that move, trim, delete, or remove ranges also remove Transitions whose
Cut they break (Requirement 2.7), in the same command result, so undo restores both.

## Components

- **`packages/transitions`:** the catalogue, Handle and duration limits, and Cut
  detection.
- **`packages/motion`:** easing, presets, Keyframe interpolation, and the evaluator.
- **`packages/text-render`:** text layout (line breaking, alignment, letter positions)
  and drawing on a Canvas 2D API. It knows nothing about the browser or Node.
- **`packages/fonts`:** the font files, licences, metadata, and a glyph coverage helper.
- **Timeline Core:** the new commands, the upgrade from schema version 1, and Transition
  cleanup in existing commands.
- **Preview Engine:**
  - a WebGL2 compositor stage for Transitions, which draws both Clips' frames into
    textures and runs the shader with eased progress;
  - text and image overlays drawn through `text-render` and `motion`;
  - both Clips of a Transition stay live (playing) during it, and the composition
    reports transition layers.
- **Render Graph:**
  - `xfade` chains per video Track, with `offset` and `duration` from the model;
  - `acrossfade`, or `afade` for fades, for sound;
  - one `rawvideo` overlay input per Text Overlay, supplied by the worker.
- **Render Worker:** draws overlay frames with `@napi-rs/canvas` and pipes them to FFmpeg;
  backpressure follows FFmpeg's stdin.
- **Editor UI:**
  - a Transitions tab with a searchable, grouped picker and animated thumbnails;
  - a Text tab with the text field, style controls, presets, and animation controls;
  - Preview handles for move, resize and rotate, with snapping guides;
  - Keyframe markers and transition markers on the Timeline.

## Testing

- **Property tests:**
  - Transitions never need source beyond the Clips' media, and never change Clip
    positions or Timeline length.
  - Edits that break a Cut leave no Transitions without their Clips.
  - The motion evaluator is deterministic.
  - Keyframes are continuous at Keyframe times and hit their values exactly.
  - In and Out animations meet the rest state at their boundaries.
- **Parity tests**, run in the browser suite with FFmpeg:
  - Every Transition Kind at 0%, 50% and 100% of its duration, comparing the exported
    frame with a frame rendered by the Preview in headless Chromium (Requirement 4.2).
  - Sample text overlays and animations at several times (Requirement 9.3).
- **Unit tests:** commands, upgrade from version 1, Handle limits, presets, and glyph
  coverage.
- **Browser tests:** keyboard-only use of the picker, the Text tab, and Preview handles,
  with axe in both themes.

## Risks

- **xfade formulas:** some formulas use random or noise functions (dissolve, pixelize).
  The shaders must use the same pseudo-random function as FFmpeg, or the parity
  tolerance for those kinds will need to be relaxed. The parity tests decide.
- **Export speed:** drawing text frames in the worker costs CPU. Holding static frames and
  drawing only the overlay's bounding box keep this small.
- **Native module:** `@napi-rs/canvas` is a native module. If it fails to load on a
  platform, export of Text Overlays reports a clear error, and the rest of export still
  works.
