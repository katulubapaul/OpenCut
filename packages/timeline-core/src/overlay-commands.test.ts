import type { EditCommandV1, ProjectSnapshotV1, TextStyleV1, TrackV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { describe, expect, it } from "vitest";

import { reduceEditCommand, validateEditCommand } from "./command-reducer.js";
import { validateProject } from "./domain-models.js";
import { removedTransitions } from "./overlay-commands.js";
import { SAFE_ZONES } from "./safe-zones.js";
import { BASE_TEXT_STYLE, TITLE_PRESETS } from "./title-presets.js";

/**
 * Video Track v1: a (0-2 s, source 2-4 s), b (2-3 s, source 6-7 s), c (3-5 s, source
 * 0-2 s) of a 10 s video. Graphic Track g1: a title (0-3 s).
 */
function project(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("commands");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 10_000_000 },
  });
  builder.withTrack("video", { id: "v1" });
  builder.withTrack("graphic", { id: "g1" });
  const clip = (id: string, start: number, duration: number, source: number) =>
    builder.withClip("v1", "lecture", {
      id,
      timelineStartUs: start,
      timelineDurationUs: duration,
      sourceStartUs: source,
      sourceDurationUs: duration,
    });
  clip("a", 0, 2_000_000, 2_000_000);
  clip("b", 2_000_000, 1_000_000, 6_000_000);
  clip("c", 3_000_000, 2_000_000, 0);
  const snapshot = builder.build();
  const variant = snapshot.variants[snapshot.activeVariantId];
  const g1 = variant?.tracks.find((track) => track.id === "g1");
  g1?.clips.push({
    id: "title",
    assetId: null,
    timelineStartUs: 0,
    timelineDurationUs: 3_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 3_000_000,
    transform: null,
    gain: null,
    generatedContent: {
      type: "text",
      text: "Fractions",
      style: {
        fontFamily: "Inter",
        fontSizePx: 64,
        color: "#fff",
        backgroundColor: null,
        align: "center",
      },
    },
  });
  return snapshot;
}

const VARIANT = "variant-commands";

function run(snapshot: ProjectSnapshotV1, ...commands: EditCommandV1[]): ProjectSnapshotV1 {
  let current = snapshot;
  for (const command of commands) {
    const withVariant =
      "variantId" in command ? { ...command, variantId: current.activeVariantId } : command;
    current = reduceEditCommand(current, withVariant as EditCommandV1);
    const valid = validateProject(current);
    expect(valid.success ? [] : valid.issues.map((issue) => issue.message)).toEqual([]);
  }
  return current;
}

function errors(snapshot: ProjectSnapshotV1, command: EditCommandV1): string[] {
  const result = validateEditCommand(snapshot, {
    ...command,
    variantId: snapshot.activeVariantId,
  } as EditCommandV1);
  return result.valid ? [] : [...result.errors];
}

function track(snapshot: ProjectSnapshotV1, id: string): TrackV1 {
  const found = snapshot.variants[snapshot.activeVariantId]?.tracks.find((item) => item.id === id);
  if (found === undefined) throw new Error(`No track ${id}`);
  return found;
}

const wipe = (change: object = {}): EditCommandV1 => ({
  type: "set_transition",
  variantId: VARIANT,
  trackId: "v1",
  transition: {
    id: "t1",
    kind: "wipe_left",
    fromClipId: "a",
    toClipId: "b",
    durationUs: 500_000,
    easing: "ease_in_out",
    audioCrossfade: true,
    ...change,
  },
});

describe("Transition commands", () => {
  it("adds, replaces, and removes a Transition without moving any Clip", () => {
    const before = project();
    const added = run(before, wipe());
    expect(track(added, "v1").transitions).toEqual([
      expect.objectContaining({ id: "t1", durationUs: 500_000 }),
    ]);
    expect(track(added, "v1").clips).toEqual(track(before, "v1").clips);
    expect(added.variants[added.activeVariantId]?.durationUs).toBe(5_000_000);

    // A different Transition on the same Cut replaces the first.
    const replaced = run(added, wipe({ id: "t2", kind: "dissolve" }));
    expect(track(replaced, "v1").transitions?.map((item) => [item.id, item.kind])).toEqual([
      ["t2", "dissolve"],
    ]);

    const removed = run(replaced, {
      type: "remove_transition",
      variantId: VARIANT,
      trackId: "v1",
      transitionId: "t2",
    });
    expect(track(removed, "v1").transitions).toEqual([]);
    expect(
      errors(removed, {
        type: "remove_transition",
        variantId: VARIANT,
        trackId: "v1",
        transitionId: "t2",
      }),
    ).toEqual(["Unknown transition t2"]);
  });

  it("shortens a Transition to what the Clips allow", () => {
    // b is 1 s long, so the most is 1 s.
    const result = run(project(), wipe({ durationUs: 3_000_000 }));
    expect(track(result, "v1").transitions?.[0]?.durationUs).toBe(1_000_000);
    // b -> c: c starts at source 0, so there is nothing before it.
    expect(errors(project(), wipe({ fromClipId: "b", toClipId: "c" }))).toEqual([
      "These Clips have no spare media around the Cut for a Transition",
    ]);
  });

  it("refuses Transitions that do not fit the Track", () => {
    expect(errors(project(), wipe({ kind: "nope" }))).toEqual(["Unknown Transition Kind nope"]);
    expect(errors(project(), wipe({ fromClipId: "a", toClipId: "c" }))).toContain(
      "A Transition between two Clips needs them to touch (a Cut)",
    );
    expect(errors(project(), { ...wipe(), trackId: "nope" } as EditCommandV1)).toEqual([
      "Unknown track nope",
    ]);
  });

  it("sets one Transition on every Cut that can take one, in one edit", () => {
    const result = run(project(), {
      type: "apply_transition_to_track",
      variantId: VARIANT,
      trackId: "v1",
      idPrefix: "all",
      kind: "slide_left",
      durationUs: 800_000,
      easing: "ease_out",
      audioCrossfade: false,
    });
    // a -> b fits 800 ms; b -> c has no media before c, so it is skipped.
    expect(track(result, "v1").transitions).toEqual([
      expect.objectContaining({
        id: "all~a",
        kind: "slide_left",
        fromClipId: "a",
        toClipId: "b",
        durationUs: 800_000,
      }),
    ]);
  });

  it("removes Transitions an edit separates, in the same edit", () => {
    const withTransition = run(project(), wipe());
    const before = withTransition.variants[withTransition.activeVariantId];
    const moved = run(withTransition, {
      type: "move_clip",
      variantId: VARIANT,
      sourceTrackId: "v1",
      targetTrackId: "v1",
      clipId: "b",
      timelineStartUs: 6_000_000,
    });
    expect(track(moved, "v1").transitions).toEqual([]);
    const after = moved.variants[moved.activeVariantId];
    if (before === undefined || after === undefined) throw new Error("No variant");
    expect(removedTransitions(before, after).map((item) => item.id)).toEqual(["t1"]);

    const deleted = run(withTransition, {
      type: "delete_clip",
      variantId: VARIANT,
      trackId: "v1",
      clipId: "a",
    });
    expect(track(deleted, "v1").transitions).toEqual([]);
  });

  it("keeps a Transition with the Clip end it belongs to when that Clip is split", () => {
    const withTransition = run(project(), wipe());
    const split = run(withTransition, {
      type: "split_clip",
      variantId: VARIANT,
      trackId: "v1",
      clipId: "a",
      splitAtUs: 1_000_000,
      rightClipId: "a2",
    });
    expect(track(split, "v1").transitions).toEqual([
      expect.objectContaining({ fromClipId: "a2", toClipId: "b" }),
    ]);
  });

  it("shortens a Transition when a trim leaves less media", () => {
    const withTransition = run(project(), wipe({ durationUs: 1_000_000 }));
    // Trim b to 400 ms: the Transition can be at most 400 ms now.
    const trimmed = run(withTransition, {
      type: "trim_clip",
      variantId: VARIANT,
      trackId: "v1",
      clipId: "b",
      timelineStartUs: 2_000_000,
      timelineDurationUs: 400_000,
      sourceStartUs: 6_000_000,
      sourceDurationUs: 400_000,
    });
    expect(track(trimmed, "v1").transitions?.[0]?.durationUs).toBe(400_000);
  });

  it("is undone with the edit that made it", () => {
    // Undo restores whole snapshots, so a Transition and the Clips it joins come back together.
    const before = project();
    const after = run(before, wipe());
    expect(track(before, "v1").transitions).toBeUndefined();
    expect(track(after, "v1").transitions).toHaveLength(1);
  });
});

describe("overlay commands", () => {
  const style: TextStyleV1 = { ...BASE_TEXT_STYLE, fontId: "montserrat", fontWeight: 900 };

  it("places an overlay and sets its opacity", () => {
    const transform = {
      x: 0.2,
      y: -0.3,
      scale: 1.5,
      rotationDeg: 10,
      cropTop: 0,
      cropRight: 0,
      cropBottom: 0,
      cropLeft: 0,
    };
    const result = run(project(), {
      type: "set_clip_transform",
      variantId: VARIANT,
      trackId: "g1",
      clipId: "title",
      transform,
      opacity: 0.6,
    });
    expect(track(result, "g1").clips[0]).toMatchObject({ transform, opacity: 0.6 });
    expect(
      errors(project(), {
        type: "set_clip_transform",
        variantId: VARIANT,
        trackId: "v1",
        clipId: "a",
        transform,
        opacity: 1,
      }),
    ).toEqual(["Clip a is not an overlay on a graphic track"]);
  });

  it("edits text and its style, keeping the earlier caption style for old readers", () => {
    const result = run(project(), {
      type: "update_text",
      variantId: VARIANT,
      trackId: "g1",
      clipId: "title",
      text: "Fractions\\nPart 1",
      textStyle: style,
    });
    expect(track(result, "g1").clips[0]?.generatedContent).toMatchObject({
      type: "text",
      text: "Fractions\\nPart 1",
      textStyle: style,
      style: { fontFamily: "Inter" },
    });
    expect(
      errors(project(), {
        type: "update_text",
        variantId: VARIANT,
        trackId: "g1",
        clipId: "title",
        text: "x",
        textStyle: { ...style, fontId: "papyrus" },
      }),
    ).toEqual(["Unknown font papyrus"]);
  });

  it("sets and clears animation", () => {
    const animation = {
      in: { preset: "typewriter" as const, durationUs: 800_000, easing: "linear" as const },
      out: null,
      emphasis: null,
      keyframes: [
        { atUs: 2_000_000, property: "scale" as const, value: 1.2, easing: "ease_out" as const },
      ],
    };
    const animated = run(project(), {
      type: "set_clip_animation",
      variantId: VARIANT,
      trackId: "g1",
      clipId: "title",
      animation,
    });
    expect(track(animated, "g1").clips[0]?.animation).toEqual(animation);
    const cleared = run(animated, {
      type: "set_clip_animation",
      variantId: VARIANT,
      trackId: "g1",
      clipId: "title",
      animation: null,
    });
    expect(track(cleared, "g1").clips[0]?.animation).toBeNull();
    expect(
      errors(project(), {
        type: "set_clip_animation",
        variantId: VARIANT,
        trackId: "g1",
        clipId: "title",
        animation: {
          ...animation,
          keyframes: [{ atUs: 9_000_000, property: "x", value: 0, easing: "linear" }],
        },
      }),
    ).toEqual(["Keyframes must be within the Clip"]);
  });

  it("applies every Title Preset inside the Safe Zone of both aspect ratios, keeping the text", () => {
    for (const ratio of ["16:9", "9:16"] as const) {
      let snapshot = project();
      if (ratio === "9:16")
        snapshot = run(snapshot, {
          type: "set_aspect_ratio",
          variantId: VARIANT,
          aspectRatio: "9:16",
        });
      const variant = snapshot.variants[snapshot.activeVariantId];
      if (variant === undefined) throw new Error("No variant");
      const safe = SAFE_ZONES[variant.safeZonePreset].safe;
      for (const preset of TITLE_PRESETS) {
        const result = run(snapshot, {
          type: "apply_title_preset",
          variantId: VARIANT,
          trackId: "g1",
          clipId: "title",
          presetId: preset.id,
        });
        const clip = track(result, "g1").clips[0];
        expect(clip?.generatedContent).toMatchObject({ type: "text", text: "Fractions" });
        const centreX = 0.5 + (clip?.transform?.x ?? 0);
        const centreY = 0.5 + (clip?.transform?.y ?? 0);
        expect(centreX, `${preset.id} ${ratio}`).toBeGreaterThanOrEqual(safe.left);
        expect(centreX).toBeLessThanOrEqual(safe.right);
        expect(centreY, `${preset.id} ${ratio}`).toBeGreaterThanOrEqual(safe.top);
        expect(centreY).toBeLessThanOrEqual(safe.bottom);
        const textStyle =
          clip?.generatedContent?.type === "text" ? clip.generatedContent.textStyle : undefined;
        expect(textStyle?.maxWidth).toBeLessThanOrEqual(safe.right - safe.left + 1e-9);
        expect(clip?.animation).toEqual(preset.animation);
      }
    }
    expect(
      errors(project(), {
        type: "apply_title_preset",
        variantId: VARIANT,
        trackId: "g1",
        clipId: "title",
        presetId: "nope",
      }),
    ).toEqual(["Unknown title preset nope"]);
    expect(TITLE_PRESETS.length).toBeGreaterThanOrEqual(7);
  });

  it("styles several Text Overlays in one edit, keeping their text, and sets animation when given", () => {
    const snapshot = project();
    const g1 = track(snapshot, "g1");
    const title = g1.clips[0]!;
    g1.clips.push({
      ...title,
      id: "subtitle",
      timelineStartUs: 3_000_000,
      timelineDurationUs: 1_000_000,
      generatedContent: { ...(title.generatedContent as object), text: "Halves" } as never,
    });
    const style = { ...TITLE_PRESETS[0]!.style } as Record<string, unknown>;
    const textStyle = { ...BASE_TEXT_STYLE, ...style };
    const command: EditCommandV1 = {
      type: "style_text_overlays",
      variantId: VARIANT,
      targets: [
        { trackId: "g1", clipId: "title" },
        { trackId: "g1", clipId: "subtitle" },
      ],
      textStyle,
    };
    const styled = run(snapshot, command);
    for (const [id, text] of [
      ["title", "Fractions"],
      ["subtitle", "Halves"],
    ] as const) {
      const clip = track(styled, "g1").clips.find((item) => item.id === id);
      expect(clip?.generatedContent).toMatchObject({ type: "text", text, textStyle });
      // Without an animation in the command, the animation is left as it was.
      expect(clip?.animation).toBeUndefined();
    }
    const animation = TITLE_PRESETS[0]!.animation;
    const animated = run(snapshot, {
      ...command,
      targets: [{ trackId: "g1", clipId: "subtitle" }],
      animation,
    } as EditCommandV1);
    expect(track(animated, "g1").clips.find((item) => item.id === "subtitle")?.animation).toEqual(
      animation,
    );

    expect(
      errors(snapshot, {
        ...command,
        targets: [
          { trackId: "g1", clipId: "title" },
          { trackId: "g1", clipId: "title" },
          { trackId: "v1", clipId: "a" },
        ],
      } as EditCommandV1),
    ).toEqual(["Clip title is listed twice", "Clip a is not an overlay on a graphic track"]);
    expect(
      errors(snapshot, {
        ...command,
        animation: {
          ...animation,
          keyframes: [{ atUs: 2_000_000, property: "x", value: 0, easing: "linear" }],
        },
      } as EditCommandV1),
    ).toEqual(["Keyframes must be within the Clip"]);
  });
});
