import type { ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { describe, expect, it } from "vitest";

import { buildPlanningContext } from "./context.js";
import { compileDraft, MAX_PLAN_ITEMS } from "./draft.js";
import { AI_ITEM_ERROR_CODES, AI_PLAN_ERROR_CODES, AiPlanningError } from "./provider.js";

const STYLE = {
  fontFamily: "sans-serif",
  fontSizePx: 40,
  color: "#ffffff",
  backgroundColor: null,
  align: "center" as const,
};

/**
 * "Secret Algebra Course": a 10 s lecture at 0-10 s on Video 1, a caption at 1-2 s, an
 * empty graphics track, and a transcript with words at 1 s and 6 s.
 */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("planning").named("Secret Algebra Course");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "asset-private-id",
    kind: "video",
    sourceUri: "file:///Users/teacher/Private/algebra-final.mp4",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 10_000_000 },
  });
  builder.withTrack("video", { id: "track-video-real" });
  builder.withTrack("caption", { id: "track-caption-real" });
  builder.withTrack("graphic", { id: "track-graphic-real" });
  builder.withClip("track-video-real", "asset-private-id", {
    id: "clip-real",
    timelineStartUs: 0,
    timelineDurationUs: 10_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 10_000_000,
  });
  builder.withClip("track-caption-real", null, {
    id: "caption-real",
    timelineStartUs: 1_000_000,
    timelineDurationUs: 1_000_000,
    sourceStartUs: 0,
    sourceDurationUs: 1_000_000,
    generatedContent: { type: "caption", text: "Halves", style: STYLE },
  });
  const snapshot = builder.build();
  snapshot.transcripts["t"] = {
    schemaVersion: 1,
    id: "t",
    assetId: "asset-private-id",
    language: "en",
    status: "completed",
    failedRanges: [],
    segments: [
      {
        id: "s",
        text: "",
        startUs: 1_000_000,
        endUs: 6_500_000,
        words: [
          { id: "w1", text: "um", startUs: 1_000_000, endUs: 1_300_000, confidence: null },
          { id: "w2", text: "quarters", startUs: 6_000_000, endUs: 6_500_000, confidence: null },
        ],
      },
    ],
  };
  return snapshot;
}

const explained = { summary: "Change", reason: "Because it helps." };

function compile(
  snapshot: ProjectSnapshotV1,
  draft: unknown,
  selection: { startUs: number; endUs: number }[] = [],
) {
  let next = 0;
  return compileDraft(draft, {
    snapshot,
    context: buildPlanningContext(snapshot, selection),
    createClipId: () => `new-${String(next++)}`,
  });
}

describe("buildPlanningContext", () => {
  it("sends structure, captions, and placed words, with aliases instead of identifiers", () => {
    const built = buildPlanningContext(lesson(), []);
    expect(built.context).toEqual({
      timeline: {
        durationUs: 10_000_000,
        aspectRatio: "16:9",
        tracks: [
          {
            track: "track-1",
            kind: "video",
            clips: [
              {
                clip: "track-1-clip-1",
                kind: "media",
                media: "media-1",
                startUs: 0,
                endUs: 10_000_000,
                text: null,
              },
            ],
          },
          {
            track: "track-2",
            kind: "caption",
            clips: [
              {
                clip: "track-2-clip-1",
                kind: "caption",
                media: null,
                startUs: 1_000_000,
                endUs: 2_000_000,
                text: "Halves",
              },
            ],
          },
          { track: "track-3", kind: "graphic", clips: [] },
        ],
      },
      transcript: [
        [1_000_000, 1_300_000, "um"],
        [6_000_000, 6_500_000, "quarters"],
      ],
      selection: [{ startUs: 0, endUs: 10_000_000 }],
    });
    expect(built.serialized).toBe(JSON.stringify(built.context));
    for (const secret of [
      "Secret",
      "Algebra",
      "algebra-final",
      "/Users",
      "teacher",
      "asset-private-id",
      "clip-real",
      "track-video-real",
      "sha256",
      "file:",
      lesson().projectId,
    ]) {
      expect(built.serialized).not.toContain(secret);
    }
    expect(built.aliases.clips.get("track-2-clip-1")).toBe("caption-real");
  });

  it("limits clips and words to the selection", () => {
    const built = buildPlanningContext(lesson(), [{ startUs: 5_000_000, endUs: 7_000_000 }]);
    expect(built.context.transcript).toEqual([[6_000_000, 6_500_000, "quarters"]]);
    expect(built.context.timeline.tracks[1]?.clips).toEqual([]);
    expect(built.context.timeline.tracks[0]?.clips).toHaveLength(1);
  });
});

describe("compileDraft", () => {
  it("compiles each supported operation into one validated Edit Command", () => {
    const snapshot = lesson();
    const result = compile(snapshot, {
      items: [
        { op: "remove_range", startUs: 1_000_000, endUs: 1_300_000, ...explained },
        { op: "add_chapter_marker", atUs: 5_000_000, title: "Quarters", ...explained },
        { op: "add_title_card", startUs: 0, endUs: 2_000_000, text: "Fractions 101", ...explained },
        {
          op: "add_emphasis",
          startUs: 6_000_000,
          endUs: 6_500_000,
          label: "Key idea",
          ...explained,
        },
        { op: "update_caption", clip: "track-2-clip-1", text: "Halves!", ...explained },
        { op: "style_captions", style: { fontSizePx: 60, color: "#ffd500" }, ...explained },
      ],
    });
    expect(result.omitted).toEqual([]);
    expect(result.items.map((item) => [item.command.type, item.affectedRange])).toEqual([
      ["remove_timeline_range", { startUs: 1_000_000, endUs: 1_300_000 }],
      ["add_clip", { startUs: 5_000_000, endUs: 6_000_000 }],
      ["add_clip", { startUs: 0, endUs: 2_000_000 }],
      ["add_clip", { startUs: 6_000_000, endUs: 6_500_000 }],
      ["update_caption", { startUs: 1_000_000, endUs: 2_000_000 }],
      ["set_caption_clips", { startUs: 1_000_000, endUs: 2_000_000 }],
    ]);
    expect(result.items[1]?.command).toMatchObject({
      trackId: "track-graphic-real",
      clip: { generatedContent: { type: "chapter_marker", title: "Quarters" } },
    });
    // Aliases are resolved to real IDs only here.
    expect(result.items[4]?.command).toMatchObject({
      trackId: "track-caption-real",
      clipId: "caption-real",
      text: "Halves!",
      style: STYLE,
    });
    expect(result.items[5]?.command).toMatchObject({
      clips: [
        {
          id: "caption-real",
          generatedContent: { style: { ...STYLE, fontSizePx: 60, color: "#ffd500" } },
        },
      ],
    });
    expect(result.items.every((item) => item.reason === "Because it helps.")).toBe(true);
  });

  it("leaves out unusable items with a plain reason and keeps the rest", () => {
    const snapshot = lesson();
    const result = compile(
      snapshot,
      {
        items: [
          { op: "remove_range", startUs: 5_000_000, endUs: 5_500_000, ...explained },
          { op: "delete_project", ...explained },
          {
            op: "remove_range",
            startUs: 5_000_000,
            endUs: 5_200_000,
            summary: "No reason",
            reason: "",
          },
          { op: "remove_range", startUs: 9_000_000, endUs: 12_000_000, ...explained },
          { op: "remove_range", startUs: 1_000_000, endUs: 1_300_000, ...explained },
          { op: "update_caption", clip: "caption-real", text: "x", ...explained },
          { op: "add_title_card", startUs: 5_500_000, endUs: 5_500_000, text: "x", ...explained },
          {
            op: "remove_range",
            startUs: 5_000_000,
            endUs: 5_100_000,
            extra: "field",
            ...explained,
          },
        ],
      },
      [{ startUs: 4_000_000, endUs: 8_000_000 }],
    );
    expect(result.items.map((item) => item.affectedRange)).toEqual([
      { startUs: 5_000_000, endUs: 5_500_000 },
    ]);
    expect(result.omitted.map((item) => [item.index, item.code])).toEqual([
      [1, AI_ITEM_ERROR_CODES.invalidShape],
      [2, AI_ITEM_ERROR_CODES.invalidShape],
      [3, AI_ITEM_ERROR_CODES.outOfRange],
      [4, AI_ITEM_ERROR_CODES.outsideSelection],
      [5, AI_ITEM_ERROR_CODES.unknownReference],
      [6, AI_ITEM_ERROR_CODES.outOfRange],
      [7, AI_ITEM_ERROR_CODES.invalidShape],
    ]);
    expect(result.omitted.every((item) => item.message.length > 0)).toBe(true);
  });

  it("explains unsupported requests and rejects unreadable or empty answers", () => {
    const snapshot = lesson();
    const failure = (draft: unknown) => {
      try {
        compile(snapshot, draft);
      } catch (error) {
        if (error instanceof AiPlanningError) return [error.code, error.message];
        throw error;
      }
      throw new Error("Expected a failure");
    };
    const [code, message] = failure({ unsupported: "I cannot color grade.", items: [] });
    expect(code).toBe(AI_PLAN_ERROR_CODES.unsupported);
    expect(message).toContain("cannot be done with the editing operations OpenCut supports");
    expect(message).toContain("I cannot color grade.");
    expect(failure("not json")[0]).toBe(AI_PLAN_ERROR_CODES.invalidOutput);
    expect(failure({ items: [], extra: true })[0]).toBe(AI_PLAN_ERROR_CODES.invalidOutput);
    expect(failure({ items: [] })[0]).toBe(AI_PLAN_ERROR_CODES.empty);
    expect(failure({ items: [{ op: "nope" }] })[0]).toBe(AI_PLAN_ERROR_CODES.invalidOutput);
  });

  it("limits plan size and needs a target track", () => {
    const many = compile(lesson(), {
      items: Array.from({ length: MAX_PLAN_ITEMS + 3 }, (_, index) => ({
        op: "add_emphasis",
        startUs: index * 100_000,
        endUs: index * 100_000 + 50_000,
        label: "x",
        ...explained,
      })),
    });
    expect(many.items).toHaveLength(MAX_PLAN_ITEMS);
    expect(many.omitted.map((item) => item.code)).toEqual(
      Array(3).fill(AI_ITEM_ERROR_CODES.tooMany),
    );

    const snapshot = lesson();
    const variant = snapshot.variants[snapshot.activeVariantId];
    if (variant === undefined) throw new Error("No variant");
    variant.tracks = variant.tracks.filter((track) => track.kind !== "graphic");
    const noGraphics = compile(snapshot, {
      items: [
        { op: "add_emphasis", startUs: 0, endUs: 100_000, label: "x", ...explained },
        { op: "remove_range", startUs: 0, endUs: 100_000, ...explained },
      ],
    });
    expect(noGraphics.omitted.map((item) => item.code)).toEqual([AI_ITEM_ERROR_CODES.noTarget]);
  });
});
