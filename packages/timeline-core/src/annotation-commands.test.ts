import type { ClipV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { describe, expect, it } from "vitest";

import { reduceEditCommand, validateEditCommand } from "./command-reducer.js";
import { validateProject } from "./domain-models.js";

const ARROW = {
  shape: "arrow" as const,
  x1: 0.2,
  y1: 0.8,
  x2: 0.5,
  y2: 0.5,
  color: "#ff9800",
  strokeWidthPx: 8,
  label: "",
};

function project(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("annotation");
  builder.withTrack("graphic", { id: "g" });
  builder.withClip("g", null, {
    id: "a",
    timelineStartUs: 0,
    timelineDurationUs: 3_000_000,
    generatedContent: { type: "annotation", ...ARROW },
  } as Partial<ClipV1>);
  return builder.build();
}

describe("annotation clips", () => {
  it("are valid graphics, and update_annotation changes every setting", () => {
    const snapshot = project();
    expect(validateProject(snapshot).success).toBe(true);
    const step = {
      shape: "step" as const,
      x1: 0.1,
      y1: 0.1,
      x2: 0.15,
      y2: 0.18,
      color: "#43a047",
      strokeWidthPx: 4,
      label: "3",
    };
    const after = reduceEditCommand(snapshot, {
      type: "update_annotation",
      variantId: snapshot.activeVariantId,
      trackId: "g",
      clipId: "a",
      ...step,
    });
    expect(after.variants[after.activeVariantId]?.tracks[0]?.clips[0]?.generatedContent).toEqual({
      type: "annotation",
      ...step,
    });
  });

  it("refuses other clips, unknown colours and overlong labels", () => {
    const snapshot = project();
    const result = validateEditCommand(snapshot, {
      type: "update_annotation",
      variantId: snapshot.activeVariantId,
      trackId: "g",
      clipId: "nope",
      ...ARROW,
    });
    expect(result.valid ? [] : result.errors).toContain("Unknown clip nope");
    for (const change of [{ color: "orange" }, { label: "x".repeat(61) }, { strokeWidthPx: 0 }]) {
      const broken = structuredClone(snapshot);
      const clip = broken.variants[broken.activeVariantId]!.tracks[0]!.clips[0]!;
      clip.generatedContent = { type: "annotation", ...ARROW, ...change };
      expect(validateProject(broken).success, JSON.stringify(change)).toBe(false);
    }
  });

  it("keeps step badges to 3 characters, and lets a shortcut have longer keys", () => {
    const snapshot = project();
    const update = (shape: "step" | "keys", label: string) =>
      validateEditCommand(snapshot, {
        type: "update_annotation",
        variantId: snapshot.activeVariantId,
        trackId: "g",
        clipId: "a",
        ...ARROW,
        shape,
        label,
      });
    expect(update("step", "12")).toEqual({ valid: true });
    expect(update("step", "1234")).toMatchObject({
      valid: false,
      errors: ["Step badge a may show up to 3 characters"],
    });
    expect(update("keys", "Ctrl + Shift + Page Up")).toEqual({ valid: true });
    const added = validateEditCommand(snapshot, {
      type: "add_clip",
      variantId: snapshot.activeVariantId,
      trackId: "g",
      clip: {
        id: "b",
        assetId: null,
        timelineStartUs: 0,
        timelineDurationUs: 1_000_000,
        sourceStartUs: 0,
        sourceDurationUs: 1_000_000,
        transform: null,
        gain: null,
        generatedContent: { type: "annotation", ...ARROW, shape: "step", label: "Step" },
      },
    });
    expect(added.valid ? [] : added.errors).toContain("Step badge b may show up to 3 characters");
  });
});
