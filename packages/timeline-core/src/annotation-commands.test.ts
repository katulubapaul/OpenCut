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

  it("gives code only to code callouts, and keeps them to 40 lines", () => {
    const snapshot = project();
    const code = {
      text: "print(1)",
      language: "python" as const,
      highlightLines: [1],
      theme: "dark" as const,
      lineNumbers: true,
    };
    const update = (shape: "code" | "box", withCode: typeof code | undefined) =>
      validateEditCommand(snapshot, {
        type: "update_annotation",
        variantId: snapshot.activeVariantId,
        trackId: "g",
        clipId: "a",
        ...ARROW,
        shape,
        ...(withCode === undefined ? {} : { code: withCode }),
      });
    expect(update("code", code)).toEqual({ valid: true });
    expect(update("code", undefined)).toMatchObject({
      errors: ["Code callout a has no code"],
    });
    expect(update("box", code)).toMatchObject({
      errors: ["Annotation a is not a code callout, so it cannot have code"],
    });
    expect(update("code", { ...code, text: "x\n".repeat(40) })).toMatchObject({
      errors: ["Code callout a may show up to 40 lines"],
    });
    const after = reduceEditCommand(snapshot, {
      type: "update_annotation",
      variantId: snapshot.activeVariantId,
      trackId: "g",
      clipId: "a",
      ...ARROW,
      shape: "code",
      code,
    });
    expect(
      after.variants[after.activeVariantId]?.tracks[0]?.clips[0]?.generatedContent,
    ).toMatchObject({
      shape: "code",
      code,
    });
    expect(validateProject(after).success).toBe(true);
    // Switching back to another shape drops the code.
    const back = reduceEditCommand(after, {
      type: "update_annotation",
      variantId: after.activeVariantId,
      trackId: "g",
      clipId: "a",
      ...ARROW,
    });
    expect(
      back.variants[back.activeVariantId]?.tracks[0]?.clips[0]?.generatedContent,
    ).not.toHaveProperty("code");
  });

  it("gives card text only to cards, and a quiz its right answer", () => {
    const snapshot = project();
    const card = { kind: "quiz" as const, title: "Q", items: ["a", "b"], answer: 1 };
    const update = (
      shape: "card" | "box",
      withCard:
        | typeof card
        | { kind: "list"; title: string; items: string[]; answer: number | null }
        | undefined,
    ) =>
      validateEditCommand(snapshot, {
        type: "update_annotation",
        variantId: snapshot.activeVariantId,
        trackId: "g",
        clipId: "a",
        ...ARROW,
        shape,
        ...(withCard === undefined ? {} : { card: withCard }),
      });
    expect(update("card", card)).toEqual({ valid: true });
    expect(update("card", undefined)).toMatchObject({ errors: ["Card a has no text"] });
    expect(update("box", card)).toMatchObject({
      errors: ["Annotation a is not a card, so it cannot have card text"],
    });
    expect(update("card", { ...card, answer: 2 })).toMatchObject({
      errors: ["Quiz a needs its right answer among its answers"],
    });
    expect(update("card", { kind: "list", title: "L", items: [], answer: 0 })).toMatchObject({
      errors: ["Only a quiz has a right answer"],
    });
  });
});
