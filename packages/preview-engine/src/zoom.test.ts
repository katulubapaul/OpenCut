import { ProjectBuilder } from "@opencut/test-fixtures";
import type { ClipV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { describe, expect, it } from "vitest";

import { composeAt, type PreviewComposition } from "./composition.js";
import { drawComposition, type Canvas2DLike } from "./compositor.js";

function recorder() {
  const calls: string[] = [];
  const context: Canvas2DLike = {
    fillStyle: "",
    font: "",
    textAlign: "",
    textBaseline: "",
    canvas: { id: "canvas" },
    save: () => calls.push("save"),
    restore: () => calls.push("restore"),
    setTransform: (a, _b, _c, d) => calls.push(`transform ${String(a)} ${String(d)}`),
    translate: () => undefined,
    rotate: () => undefined,
    fillRect: () => undefined,
    drawImage: (image, ...rest: number[]) =>
      calls.push(`draw ${(image as { id?: string }).id ?? "?"} ${rest.join(" ")}`),
    fillText: () => undefined,
    measureText: () => ({ width: 0 }),
  };
  return { context, calls };
}

/** A 4 s timeline with a 2x zoom towards the top left from 1 s to 3 s, easing for 0.5 s. */
function project(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("preview-zoom");
  builder.withTrack("graphic", { id: "g" });
  builder.withClip("g", null, {
    id: "title",
    timelineStartUs: 0,
    timelineDurationUs: 4_000_000,
    generatedContent: {
      type: "text",
      text: "Hello",
      style: {
        fontFamily: "sans-serif",
        fontSizePx: 40,
        color: "#fff",
        backgroundColor: null,
        align: "center",
      },
    },
  } as Partial<ClipV1>);
  builder.withTrack("graphic", { id: "z", order: 5 });
  builder.withClip("z", null, {
    id: "closer",
    timelineStartUs: 1_000_000,
    timelineDurationUs: 2_000_000,
    generatedContent: {
      type: "zoom",
      center: { x: 0.25, y: 0.3 },
      scale: 2,
      rampUs: 500_000,
    },
  } as Partial<ClipV1>);
  return builder.build() as ProjectSnapshotV1;
}

describe("zoom in the Preview", () => {
  it("is a layer above what it enlarges, with the view at that moment", () => {
    const snapshot = project();
    const at = (timeUs: number) => composeAt(snapshot, timeUs);
    expect(at(500_000).layers.map((layer) => layer.kind)).toEqual(["text"]);
    const held = at(2_000_000).layers.at(-1);
    expect(held).toMatchObject({
      kind: "zoom",
      view: { x: 0, width: 0.5, height: 0.5 },
    });
    expect(at(2_000_000).layers.map((layer) => layer.kind)).toEqual(["text", "zoom"]);
  });

  it("draws the part of the canvas it shows over the whole canvas", () => {
    const { context, calls } = recorder();
    const composition: PreviewComposition = {
      variantId: "v",
      timeUs: 0,
      durationUs: 1,
      canvas: { width: 1920, height: 1080 },
      layers: [
        {
          kind: "zoom",
          trackId: "z",
          clipId: "closer",
          index: 0,
          view: { x: 0, y: 0.05, width: 0.5, height: 0.5 },
        },
      ],
      audio: [],
    };
    drawComposition(context, composition, { scale: 0.5 } as never);
    // At half quality the canvas is 960x540: the top-left half-size part, scaled up.
    expect(calls.slice(-4)).toEqual([
      "save",
      "transform 1 1",
      "draw canvas 0 27 480 270 0 0 960 540",
      "restore",
    ]);
  });
});
