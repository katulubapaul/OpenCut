import type { ProjectSnapshotV1 } from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import { describe, expect, it } from "vitest";

import { reduceEditCommand } from "./command-reducer.js";
import {
  buildLayoutCommand,
  cropToAspect,
  LAYOUT_TEMPLATES,
  LayoutTemplateError,
  layoutTransforms,
  templatesFor,
} from "./layout-templates.js";

const CAPTION_STYLE = {
  fontFamily: "sans-serif",
  fontSizePx: 40,
  color: "#fff",
  backgroundColor: null,
  align: "center" as const,
};

/** Slides (16:9), presenter (16:9), a caption, and narration audio. */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("layouts");
  const slides = builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "slides-asset" });
  const presenter = builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "presenter-asset" });
  const audio = builder.withAsset(MEDIA_FIXTURES.spokenAudio, { id: "audio-asset" });
  builder.withTrack("video", { id: "v1" });
  builder.withTrack("video", { id: "v2" });
  builder.withTrack("caption", { id: "c1" });
  builder.withTrack("audio", { id: "a1" });
  builder.withClip("v1", slides.id, { id: "slides" });
  builder.withClip("v2", presenter.id, { id: "presenter" });
  builder.withClip("c1", null, {
    id: "caption",
    timelineDurationUs: 1_000_000,
    generatedContent: { type: "caption", text: "Halves", style: CAPTION_STYLE },
  });
  builder.withClip("a1", audio.id, { id: "voice" });
  return builder.build() as ProjectSnapshotV1;
}

function vertical(snapshot: ProjectSnapshotV1): ProjectSnapshotV1 {
  return reduceEditCommand(snapshot, {
    type: "create_variant",
    sourceVariantId: snapshot.activeVariantId,
    variantId: "vertical",
    aspectRatio: "9:16",
    name: "TikTok",
  });
}

describe("cropToAspect", () => {
  it("crops the long side around the subject and stays inside the picture", () => {
    const keep = 9 / 16 / (16 / 9);
    const centered = cropToAspect(16 / 9, 9 / 16);
    expect(centered.cropLeft).toBeCloseTo((1 - keep) / 2, 5);
    expect(centered.cropRight).toBeCloseTo((1 - keep) / 2, 5);
    const left = cropToAspect(16 / 9, 9 / 16, 0);
    expect([left.cropLeft, left.cropRight]).toEqual([0, expect.closeTo(1 - keep, 5) as number]);
    const right = cropToAspect(16 / 9, 9 / 16, 1);
    expect(right.cropRight).toBeCloseTo(0, 5);
    expect(cropToAspect(9 / 16, 16 / 9).cropTop).toBeGreaterThan(0);
    expect(cropToAspect(16 / 9, 16 / 9)).toMatchObject({ cropLeft: 0, cropTop: 0 });
  });
});

describe("layout templates", () => {
  it("lists horizontal and vertical templates", () => {
    expect(templatesFor("16:9").map((item) => item.id)).toEqual([
      "youtube_full",
      "youtube_picture_in_picture",
    ]);
    expect(templatesFor("9:16").map((item) => item.id)).toEqual(["tiktok_fill", "tiktok_split"]);
    expect(LAYOUT_TEMPLATES.every((item) => item.roles.includes("main"))).toBe(true);
  });

  it("places slides and presenter picture-in-picture inside the frame", () => {
    const snapshot = lesson();
    const transforms = layoutTransforms(
      snapshot,
      snapshot.activeVariantId,
      "youtube_picture_in_picture",
      {
        main: ["slides"],
        presenter: ["presenter"],
        captions: ["caption"],
      },
    );
    expect(transforms["slides"]).toMatchObject({ x: 0, y: 0, scale: 1 });
    const inset = transforms["presenter"]!;
    expect(inset.scale).toBeLessThan(0.5);
    // The inset's right and bottom edges stay inside the frame.
    expect(inset.x + inset.scale / 2).toBeLessThan(0.5);
    expect(inset.y + inset.scale / 2).toBeLessThan(0.5);
    expect(inset.x).toBeGreaterThan(0);
    expect(transforms["caption"]).toMatchObject({ y: 0 });
  });

  it("fills a vertical frame by cropping, and splits it into halves", () => {
    const snapshot = vertical(lesson());
    const fill = layoutTransforms(snapshot, "vertical", "tiktok_fill", {
      main: ["slides"],
      captions: ["caption"],
      subjectX: { slides: 0.3 },
    });
    const crop = fill["slides"]!;
    expect(1 - crop.cropLeft - crop.cropRight).toBeCloseTo(9 / 16 / (16 / 9), 5);
    expect(crop.cropLeft + (1 - crop.cropLeft - crop.cropRight) / 2).toBeCloseTo(0.3, 5);
    expect(fill["caption"]!.y).toBeLessThan(0);

    const split = layoutTransforms(snapshot, "vertical", "tiktok_split", {
      main: ["slides"],
      presenter: ["presenter"],
      captions: ["caption"],
    });
    expect(split["slides"]).toMatchObject({ y: -0.25, cropLeft: 0, cropRight: 0 });
    const bottom = split["presenter"]!;
    expect(bottom.y).toBe(0.25);
    // Cropped to the half-frame shape (1080 x 960).
    expect((16 / 9) * (1 - bottom.cropLeft - bottom.cropRight)).toBeCloseTo(1080 / 960, 5);
  });

  it("refuses layouts that do not fit the version or the clips", () => {
    const snapshot = lesson();
    const variantId = snapshot.activeVariantId;
    const refuse = (run: () => unknown, message: RegExp) => {
      expect(run).toThrow(LayoutTemplateError);
      expect(run).toThrow(message);
    };
    refuse(
      () => layoutTransforms(snapshot, variantId, "tiktok_fill", { main: ["slides"] }),
      /for 9:16 videos/,
    );
    refuse(() => layoutTransforms(snapshot, variantId, "youtube_full", { main: [] }), /main video/);
    refuse(
      () =>
        layoutTransforms(snapshot, variantId, "youtube_picture_in_picture", { main: ["slides"] }),
      /presenter video/,
    );
    refuse(
      () => layoutTransforms(snapshot, variantId, "youtube_full", { main: ["voice"] }),
      /Only video/,
    );
    refuse(
      () =>
        layoutTransforms(snapshot, variantId, "youtube_full", {
          main: ["slides"],
          captions: ["presenter"],
        }),
      /Only caption clips/,
    );
    refuse(
      () =>
        layoutTransforms(snapshot, variantId, "youtube_full", {
          main: ["slides"],
          captions: ["slides"],
        }),
      /only one place/,
    );
  });

  it("applies as one command that changes transforms and nothing else", () => {
    const base = vertical(lesson());
    const command = buildLayoutCommand(base, "vertical", "tiktok_split", {
      main: ["slides"],
      presenter: ["presenter"],
      captions: ["caption"],
    });
    const after = reduceEditCommand(base, command);
    const strip = (snapshot: ProjectSnapshotV1) =>
      snapshot.variants["vertical"]!.tracks.map((track) =>
        track.clips.map((clip) => ({ ...clip, transform: null })),
      );
    expect(strip(after)).toEqual(strip(base));
    expect(after.variants["vertical"]!.durationUs).toBe(base.variants["vertical"]!.durationUs);
    // The original version is untouched.
    expect(after.variants[base.variants["vertical"]!.derivedFromVariantId!]).toEqual(
      base.variants[base.variants["vertical"]!.derivedFromVariantId!],
    );
  });
});

describe("variants", () => {
  it("shares unchanged tracks with the source and keeps both editable", () => {
    const base = lesson();
    const sourceId = base.activeVariantId;
    const converted = vertical(base);
    const source = converted.variants[sourceId]!;
    const copy = converted.variants["vertical"]!;
    expect(converted.activeVariantId).toBe("vertical");
    expect(copy).toMatchObject({
      name: "TikTok",
      aspectRatio: "9:16",
      safeZonePreset: "tiktok",
      derivedFromVariantId: sourceId,
    });
    expect(copy.tracks).toBe(source.tracks);

    // Editing the new version leaves the original alone, and the reverse.
    const edited = reduceEditCommand(converted, {
      type: "delete_clip",
      variantId: "vertical",
      trackId: "c1",
      clipId: "caption",
    });
    expect(edited.variants[sourceId]).toEqual(base.variants[sourceId]);
    expect(edited.variants["vertical"]!.tracks.find((track) => track.id === "c1")?.clips).toEqual(
      [],
    );
    const back = reduceEditCommand(edited, { type: "select_variant", variantId: sourceId });
    expect(back.activeVariantId).toBe(sourceId);
    expect(back.variants).toBe(edited.variants);
    expect(() => reduceEditCommand(back, { type: "select_variant", variantId: "missing" })).toThrow(
      /Unknown variant/,
    );
  });

  it("changes the canvas aspect ratio without changing timing", () => {
    const base = lesson();
    const variantId = base.activeVariantId;
    const after = reduceEditCommand(base, {
      type: "set_aspect_ratio",
      variantId,
      aspectRatio: "9:16",
    });
    expect(after.variants[variantId]).toEqual({
      ...base.variants[variantId],
      aspectRatio: "9:16",
      safeZonePreset: "tiktok",
    });
  });
});
