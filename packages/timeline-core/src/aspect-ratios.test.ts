import type { ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { describe, expect, it } from "vitest";

import { reduceEditCommand } from "./command-reducer.js";
import { validateProject } from "./domain-models.js";
import { buildLayoutCommand, templatesFor } from "./layout-templates.js";
import { SAFE_ZONES } from "./safe-zones.js";

/** A 16:9 project with a 16:9 lecture on Video 1 and a caption. */
function project(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("shapes");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "lecture", kind: "video" });
  builder.withTrack("video", { id: "v" });
  builder.withTrack("caption", { id: "c" });
  builder.withClip("v", "lecture", { id: "shot", timelineDurationUs: 2_000_000 });
  builder.withClip("c", null, {
    id: "cap",
    timelineDurationUs: 1_000_000,
    generatedContent: {
      type: "caption",
      text: "Halves",
      style: {
        fontFamily: "sans-serif",
        fontSizePx: 40,
        color: "#fff",
        backgroundColor: null,
        align: "center",
      },
    },
  });
  return builder.build();
}

describe("square and portrait versions", () => {
  it("make 1:1 and 4:5 versions with the Instagram safe zone, and switch shapes", () => {
    let snapshot = project();
    const main = snapshot.activeVariantId;
    for (const [id, ratio] of [
      ["square", "1:1"],
      ["portrait", "4:5"],
    ] as const) {
      snapshot = reduceEditCommand(snapshot, {
        type: "create_variant",
        variantId: id,
        sourceVariantId: main,
        name: id,
        aspectRatio: ratio,
      });
      expect(snapshot.variants[id]).toMatchObject({
        aspectRatio: ratio,
        safeZonePreset: "instagram",
      });
    }
    expect(validateProject(snapshot).success).toBe(true);
    snapshot = reduceEditCommand(snapshot, {
      type: "set_aspect_ratio",
      variantId: "square",
      aspectRatio: "9:16",
    });
    expect(snapshot.variants.square?.safeZonePreset).toBe("tiktok");
    expect(SAFE_ZONES.instagram.overlays).toEqual([]);
  });

  it("offer a fill layout that crops a 16:9 video to the square and portrait frames", () => {
    const base = project();
    for (const [ratio, template, crop] of [
      ["1:1", "square_fill", 1 - 9 / 16],
      ["4:5", "portrait_fill", 1 - (4 / 5) * (9 / 16)],
    ] as const) {
      const snapshot = reduceEditCommand(base, {
        type: "set_aspect_ratio",
        variantId: base.activeVariantId,
        aspectRatio: ratio,
      });
      expect(templatesFor(ratio).map((item) => item.id)).toEqual([template]);
      const command = buildLayoutCommand(snapshot, snapshot.activeVariantId, template, {
        main: ["shot"],
        captions: ["cap"],
      });
      const shot = command.transforms.shot!;
      // Centred: equal crops on both sides, together the share of width the frame cannot show.
      expect(shot.cropLeft).toBeCloseTo(crop / 2, 3);
      expect(shot.cropRight).toBeCloseTo(crop / 2, 3);
      expect(command.transforms.cap?.y).toBeCloseTo(-0.04);
      expect(validateProject(reduceEditCommand(snapshot, command)).success).toBe(true);
    }
  });
});
