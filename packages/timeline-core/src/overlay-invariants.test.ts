import {
  ClipAnimationV1Schema,
  EasingSchema,
  EmphasisPresetSchema,
  EntrancePresetSchema,
  ProjectSnapshotV1Schema,
  type ClipV1,
  type ProjectSnapshotV1,
  type TextStyleV1,
  type TransitionV1,
} from "@opencut/contracts";
import { BUNDLED_FONTS } from "@opencut/fonts";
import { EASINGS, EMPHASIS_PRESETS, ENTRANCE_PRESETS } from "@opencut/motion";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { describe, expect, it } from "vitest";

import { validateProject } from "./domain-models.js";
import { clipAnimation, clipOpacity, transitionsOf } from "./overlay-invariants.js";

/** Video Track v1: a (0-2 s, source 2-4 s) and b (2-3 s, source 6-7 s) of a 10 s video. */
function project(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("overlays");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 10_000_000 },
  });
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "logo" });
  builder.withTrack("video", { id: "v1" });
  builder.withTrack("graphic", { id: "g1" });
  builder.withClip("v1", "lecture", {
    id: "a",
    timelineStartUs: 0,
    timelineDurationUs: 2_000_000,
    sourceStartUs: 2_000_000,
    sourceDurationUs: 2_000_000,
  });
  builder.withClip("v1", "lecture", {
    id: "b",
    timelineStartUs: 2_000_000,
    timelineDurationUs: 1_000_000,
    sourceStartUs: 6_000_000,
    sourceDurationUs: 1_000_000,
  });
  builder.withClip("g1", "logo", {
    id: "logo-clip",
    timelineStartUs: 0,
    timelineDurationUs: 3_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 3_000_000,
  });
  return builder.build();
}

function transition(change: Partial<TransitionV1> = {}): TransitionV1 {
  return {
    id: "t1",
    kind: "wipe_left",
    fromClipId: "a",
    toClipId: "b",
    durationUs: 500_000,
    easing: "ease_in_out",
    audioCrossfade: true,
    ...change,
  };
}

function edit(
  snapshot: ProjectSnapshotV1,
  trackId: string,
  change: (track: ProjectSnapshotV1["variants"][string]["tracks"][number]) => object,
): ProjectSnapshotV1 {
  const variant = snapshot.variants[snapshot.activeVariantId];
  if (variant === undefined) throw new Error("No variant");
  return {
    ...snapshot,
    variants: {
      ...snapshot.variants,
      [variant.id]: {
        ...variant,
        tracks: variant.tracks.map((track) =>
          track.id === trackId ? { ...track, ...change(track) } : track,
        ),
      },
    },
  };
}

function withTransitions(transitions: TransitionV1[]): ProjectSnapshotV1 {
  return edit(project(), "v1", () => ({ transitions }));
}

function messages(snapshot: ProjectSnapshotV1): string[] {
  const result = validateProject(snapshot);
  return result.success ? [] : result.issues.map((issue) => issue.message);
}

describe("Projects made before Transitions and overlays", () => {
  it("load unchanged and read with defaults", () => {
    const old = project();
    const parsed = ProjectSnapshotV1Schema.parse(old);
    // Parsing adds nothing, so saved snapshots keep their exact content.
    expect(parsed).toEqual(old);
    expect(JSON.stringify(parsed)).not.toMatch(/transitions|opacity|animation|textStyle/);
    expect(messages(old)).toEqual([]);
    const track = old.variants[old.activeVariantId]?.tracks[0];
    const clip = track?.clips[0] as ClipV1;
    expect([
      transitionsOf(track ?? { transitions: undefined }),
      clipOpacity(clip),
      clipAnimation(clip),
    ]).toEqual([[], 1, null]);
  });
});

describe("Transition rules", () => {
  it("accepts a Transition on a Cut and fades at Clip edges", () => {
    expect(
      messages(
        withTransitions([
          transition(),
          transition({
            id: "in",
            fromClipId: null,
            toClipId: "a",
            kind: "fade_black",
            durationUs: 400_000,
          }),
          transition({
            id: "out",
            fromClipId: "b",
            toClipId: null,
            kind: "fade",
            durationUs: 400_000,
          }),
        ]),
      ),
    ).toEqual([]);
  });

  it("refuses unknown kinds, missing or separated Clips, and two Transitions on one edge", () => {
    expect(messages(withTransitions([transition({ kind: "spin_3d" })]))).toContain(
      "Unknown Transition Kind spin_3d",
    );
    expect(messages(withTransitions([transition({ toClipId: "zzz" })]))).toEqual(
      expect.arrayContaining(["Transition references Clip zzz, which is not on this Track"]),
    );
    expect(messages(withTransitions([transition({ fromClipId: "b", toClipId: "a" })]))).toContain(
      "A Transition between two Clips needs them to touch (a Cut)",
    );
    expect(
      messages(
        withTransitions([
          transition(),
          transition({ id: "t2", fromClipId: null, toClipId: "b", kind: "fade" }),
        ]),
      ),
    ).toContain("Clip b already has a Transition at its start");
    expect(messages(withTransitions([transition(), transition()]))).toContain(
      "Duplicate Transition id t1",
    );
    const onGraphics = edit(project(), "g1", () => ({
      transitions: [transition({ id: "g", fromClipId: null, toClipId: "logo-clip", kind: "fade" })],
    }));
    expect(messages(onGraphics)).toEqual([]);
  });

  it("refuses Transitions longer than the Handles and Clips allow", () => {
    // b is 1 s long, so 1 s is the most; a fade at b's end may last half of b.
    expect(messages(withTransitions([transition({ durationUs: 1_000_000 })]))).toEqual([]);
    expect(messages(withTransitions([transition({ durationUs: 1_000_002 })]))).toContain(
      "Transition is longer than the 1000000 µs its Clips allow",
    );
    expect(
      messages(
        withTransitions([transition({ fromClipId: "b", toClipId: null, durationUs: 600_000 })]),
      ),
    ).toContain("Transition is longer than the 500000 µs its Clips allow");
  });
});

describe("overlay rules", () => {
  const animation = ClipAnimationV1Schema.parse({
    in: { preset: "pop", durationUs: 400_000, easing: "back" },
    out: null,
    emphasis: { preset: "pulse", periodUs: 800_000, strength: 0.5 },
    keyframes: [{ atUs: 1_000_000, property: "x", value: 0.2, easing: "ease_out" }],
  });

  it("accepts opacity and animation on graphic Tracks only", () => {
    const overlay = edit(project(), "g1", (track) => ({
      clips: track.clips.map((clip) => ({ ...clip, opacity: 0.8, animation })),
    }));
    expect(messages(overlay)).toEqual([]);
    const onVideo = edit(project(), "v1", (track) => ({
      clips: track.clips.map((clip) => ({ ...clip, animation })),
    }));
    expect(messages(onVideo)).toContain(
      "Opacity and animation belong to overlays on graphic Tracks",
    );
    const late = edit(project(), "g1", (track) => ({
      clips: track.clips.map((clip) => ({
        ...clip,
        animation: {
          ...animation,
          keyframes: [
            { atUs: 9_000_000, property: "x" as const, value: 0, easing: "linear" as const },
          ],
        },
      })),
    }));
    expect(messages(late)).toContain("Keyframes must be within the Clip");
  });

  it("checks text fonts", () => {
    const style: TextStyleV1 = {
      fontId: "comic_sans",
      fontSizePx: 64,
      fontWeight: 700,
      italic: false,
      color: "#fff",
      opacity: 1,
      outline: null,
      shadow: null,
      box: null,
      align: "center",
      lineHeight: 1.2,
      letterSpacingPx: 0,
      maxWidth: 0.9,
    };
    const caption = {
      fontFamily: "Inter",
      fontSizePx: 64,
      color: "#fff",
      backgroundColor: null,
      align: "center" as const,
    };
    const withText = (fontId: string) =>
      edit(project(), "g1", (track) => ({
        clips: [
          ...track.clips,
          {
            id: "title",
            assetId: null,
            timelineStartUs: 0,
            timelineDurationUs: 2_000_000,
            sourceStartUs: 0,
            sourceDurationUs: 2_000_000,
            transform: null,
            gain: null,
            generatedContent: {
              type: "text" as const,
              text: "Hi",
              style: caption,
              textStyle: { ...style, fontId },
            },
          },
        ],
      }));
    expect(messages(withText("comic_sans"))).toContain("Unknown font comic_sans");
    expect(messages(withText("inter"))).toEqual([]);
  });
});

describe("contract enums match the engines that use them", () => {
  it("lists the same easings, presets, and fonts", () => {
    expect(EasingSchema.options).toEqual([...EASINGS]);
    expect(EntrancePresetSchema.options).toEqual([...ENTRANCE_PRESETS]);
    expect(EmphasisPresetSchema.options).toEqual([...EMPHASIS_PRESETS]);
    expect(BUNDLED_FONTS.length).toBeGreaterThan(0);
  });
});
