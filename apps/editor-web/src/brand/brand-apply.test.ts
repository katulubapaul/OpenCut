import type { BrandKitV1, ProjectSnapshotV1, SourceAssetV1 } from "@opencut/contracts";
import { placeLayer } from "@opencut/preview-engine";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { BASE_TEXT_STYLE, reduceEditCommand, validateProject } from "@opencut/timeline-core";
import { describe, expect, it } from "vitest";

import { sequentialIds } from "../test-support/fake-service.js";
import { activeVariantOf } from "../timeline/timeline-edits.js";
import { brandTextStyle, buildBrandCommands, logoTransform } from "./brand-apply.js";

const S = 1_000_000;

const KIT: BrandKitV1 = {
  name: "Hill School",
  colors: { text: "#1b2a4a", accent: "#ffc83d" },
  headingFontId: "montserrat",
  bodyFontId: "lora",
  logo: { sourceUri: "/brand/logo.png", corner: "top_right", sizePercent: 10, opacity: 0.8 },
  introUri: "/brand/intro.mp4",
  outroUri: "/brand/outro.png",
};

const video = (id: string, seconds: number): Partial<SourceAssetV1> => ({
  id,
  kind: "video",
  probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: seconds * S },
});

/** A 10 s lesson with a title (80 px, boxed), a caption-sized text (40 px) and a marker at 6 s. */
function lesson(): { snapshot: ProjectSnapshotV1; assets: Record<string, SourceAssetV1> } {
  const builder = new ProjectBuilder("brand");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, video("rec", 10));
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, video("intro", 3));
  // A 400x200 logo.
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "logo",
    probe: {
      ...MEDIA_FIXTURES.youtubeImage.expectedProbe,
      streams: [
        { ...MEDIA_FIXTURES.youtubeImage.expectedProbe.streams[0]!, width: 400, height: 200 },
      ],
    },
  });
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "outro" });
  builder.withTrack("video", { id: "v" });
  builder.withTrack("graphic", { id: "g", rippleEnabled: false });
  builder.withClip("v", "rec", {
    id: "lesson",
    timelineStartUs: 0,
    timelineDurationUs: 10 * S,
    sourceStartUs: 0,
    sourceDurationUs: 10 * S,
  });
  for (const [id, at, size, box] of [
    ["title", 0, 80, true],
    ["note", 5 * S, 40, false],
  ] as const) {
    builder.withClip("g", null, {
      id,
      timelineStartUs: at,
      timelineDurationUs: 2 * S,
      generatedContent: {
        type: "text",
        text: id,
        style: {
          fontFamily: "sans-serif",
          fontSizePx: size,
          color: "#fff",
          backgroundColor: null,
          align: "center",
        },
        textStyle: {
          ...BASE_TEXT_STYLE,
          fontSizePx: size,
          box: box ? { color: "#000000", paddingPx: 10, radiusPx: 4 } : null,
        },
      },
    });
  }
  const snapshot = builder.build();
  return { snapshot, assets: snapshot.assets as Record<string, SourceAssetV1> };
}

describe("applying a brand kit", () => {
  it("adds the intro, outro and logo, and restyles text, all in the lesson's time", () => {
    const { snapshot, assets } = lesson();
    const built = buildBrandCommands(
      snapshot,
      KIT,
      { logo: true, text: true, intro: true, outro: true },
      { logo: assets["logo"], intro: assets["intro"], outro: assets["outro"] },
      sequentialIds("b"),
    );
    expect(built.problems).toEqual([]);
    expect(built.done).toEqual(["intro", "outro", "logo", "2 texts"]);
    const after = built.commands.reduce(
      (current, command) => reduceEditCommand(current, command),
      snapshot,
    );
    expect(validateProject(after).success).toBe(true);
    const variant = activeVariantOf(after)!;
    const clips = (trackId: string) =>
      variant.tracks
        .find((track) => track.id === trackId)!
        .clips.map((clip) => [
          clip.assetId ?? clip.id,
          clip.timelineStartUs,
          clip.timelineDurationUs,
        ])
        .sort((a, b) => Number(a[1]) - Number(b[1]));
    // Intro (3 s), the lesson moved to 3-13 s, then the outro (a picture, 5 s).
    expect(clips("v")).toEqual([
      ["intro", 0, 3 * S],
      ["rec", 3 * S, 10 * S],
      ["outro", 13 * S, 5 * S],
    ]);
    // Text on a track without ripple still moved with the lesson.
    expect(clips("g").map(([id, at]) => [id, at])).toEqual([
      ["title", 3 * S],
      ["note", 8 * S],
    ]);
    // The logo covers the lesson only, on top of everything.
    const top = variant.tracks.reduce((a, b) => (b.order > a.order ? b : a));
    expect(
      top.clips.map((clip) => [
        clip.assetId,
        clip.timelineStartUs,
        clip.timelineDurationUs,
        clip.opacity,
      ]),
    ).toEqual([["logo", 3 * S, 10 * S, 0.8]]);
    const styles = variant.tracks
      .find((track) => track.id === "g")!
      .clips.map((clip) =>
        clip.generatedContent?.type === "text" ? clip.generatedContent.textStyle : null,
      );
    expect(styles.map((style) => [style?.fontId, style?.color, style?.box?.color ?? null])).toEqual(
      [
        ["montserrat", "#1b2a4a", "#ffc83d"],
        ["lora", "#1b2a4a", null],
      ],
    );
  });

  it("puts the logo in its corner, at its size, a margin from the edges", () => {
    const canvas = { width: 1920, height: 1080 };
    const picture = { width: 400, height: 200 };
    for (const corner of ["top_left", "top_right", "bottom_left", "bottom_right"] as const) {
      const transform = logoTransform(
        { sourceUri: "x", corner, sizePercent: 10, opacity: 1 },
        picture,
        canvas,
      );
      const placed = placeLayer(picture.width, picture.height, canvas, transform)!;
      // 10% of 1920 is 192 px wide (96 high), 3% of 1920 (57.6 px) from the edges.
      expect(Math.round(placed.width)).toBe(192);
      expect(Math.round(placed.height)).toBe(96);
      const left = placed.centerX - placed.width / 2;
      const topEdge = placed.centerY - placed.height / 2;
      expect(Math.round(corner.endsWith("left") ? left : canvas.width - left - placed.width)).toBe(
        58,
      );
      expect(
        Math.round(corner.startsWith("top") ? topEdge : canvas.height - topEdge - placed.height),
      ).toBe(58);
    }
  });

  it("does only the parts asked for, and says what could not be done", () => {
    const { snapshot, assets } = lesson();
    const built = buildBrandCommands(
      snapshot,
      { ...KIT, introUri: null },
      { logo: true, text: false, intro: true, outro: true },
      { logo: undefined, outro: assets["outro"] },
      sequentialIds("c"),
    );
    expect(built.done).toEqual(["outro"]);
    expect(built.problems).toEqual(["The logo file could not be imported."]);
    expect(built.commands.map((command) => command.type)).toEqual(["add_clip"]);
  });

  it("uses the heading font for titles only", () => {
    expect(brandTextStyle({ ...BASE_TEXT_STYLE, fontSizePx: 64 }, KIT).fontId).toBe("montserrat");
    expect(brandTextStyle({ ...BASE_TEXT_STYLE, fontSizePx: 63 }, KIT).fontId).toBe("lora");
  });
});
