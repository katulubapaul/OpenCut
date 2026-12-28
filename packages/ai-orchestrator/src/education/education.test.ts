import type { ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { reduceEditCommand } from "@opencut/timeline-core";
import { describe, expect, it } from "vitest";

import { buildPlanningContext } from "../planning/context.js";
import { compileDraft } from "../planning/draft.js";
import {
  buildBRollSuggestions,
  buildCaptionStyling,
  buildChapterMarkers,
  buildEmphasis,
  buildFillerRemovals,
  buildJumpCuts,
  buildRemovals,
  buildSilenceRemovals,
  buildTitleCard,
} from "./builders.js";
import { EducationEditPlanner, selectTopics } from "./planner.js";

const S = 1_000_000;
/** Seconds to whole microseconds, free of floating-point error. */
const us = (seconds: number) => Math.round(seconds * S);
const WORDS: [string, number, number][] = [
  ["Welcome", 0, 0.5],
  ["to", 0.6, 0.8],
  ["fractions.", 0.9, 1.5],
  ["Um,", 3.0, 3.3],
  ["remember", 3.4, 3.9],
  ["that", 4.0, 4.2],
  ["the", 4.3, 4.4],
  ["denominator", 4.5, 5.2],
  ["counts", 5.3, 5.8],
  ["equal", 5.9, 6.3],
  ["parts.", 6.4, 7.0],
  ["Next", 7.8, 8.2],
  ["we", 8.3, 8.5],
  ["Now", 40.0, 40.3],
  ["equivalent", 40.4, 41.0],
  ["fractions", 41.1, 41.8],
  ["matter.", 41.9, 42.4],
];

/** A 60 s lecture with the words above, and one caption at 1-2 s. */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("education").named("Fractions");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 60 * S },
  });
  builder.withTrack("video", { id: "video" });
  builder.withTrack("caption", { id: "captions" });
  builder.withTrack("graphic", { id: "graphics" });
  builder.withClip("video", "lecture", {
    id: "main",
    timelineStartUs: 0,
    timelineDurationUs: 60 * S,
    sourceStartUs: 0,
    sourceDurationUs: 60 * S,
  });
  builder.withClip("captions", null, {
    id: "cap",
    timelineStartUs: S,
    timelineDurationUs: S,
    sourceStartUs: 0,
    sourceDurationUs: S,
    generatedContent: {
      type: "caption",
      text: "Fractions",
      style: {
        fontFamily: "serif",
        fontSizePx: 30,
        color: "#cccccc",
        backgroundColor: null,
        align: "left",
      },
    },
  });
  const snapshot = builder.build();
  snapshot.transcripts["t"] = {
    schemaVersion: 1,
    id: "t",
    assetId: "lecture",
    language: "en",
    status: "completed",
    failedRanges: [],
    segments: [
      {
        id: "s",
        text: "",
        startUs: 0,
        endUs: 43 * S,
        words: WORDS.map(([text, start, end], index) => ({
          id: `w${String(index)}`,
          text,
          startUs: Math.round(start * S),
          endUs: Math.round(end * S),
          confidence: null,
        })),
      },
    ],
  };
  return snapshot;
}

const context = (selection: { startUs: number; endUs: number }[] = []) =>
  buildPlanningContext(lesson(), selection).context;

describe("education builders", () => {
  it("removes filler words exactly where they are spoken", () => {
    expect(
      buildFillerRemovals(context()).map((item) => [item.startUs, item.endUs, item.summary]),
    ).toEqual([[us(3), us(3.3), "Remove the filler word “um”"]]);
  });

  it("shortens long pauses to a short beat and tightens short pauses", () => {
    // 1.5 s pause after "fractions.": remove 1.1 s, keep 0.2 s beside each word.
    expect(buildSilenceRemovals(context()).map((item) => [item.startUs, item.endUs])).toEqual([
      [us(1.7), us(2.8)],
      [us(8.7), us(39.8)],
    ]);
    // 0.8 s pause before "Next": remove 0.6 s.
    expect(buildJumpCuts(context()).map((item) => [item.startUs, item.endUs])).toEqual([
      [us(7.1), us(7.7)],
    ]);
    // 0.1 s pauses are left alone.
    expect(
      buildJumpCuts(context()).some((item) => item.startUs > us(3.3) && item.endUs < 4 * S),
    ).toBe(false);
  });

  it("combines removals without overlap, sorted by time, and respects the selection", () => {
    const all = buildRemovals(context(), { fillers: true, silence: true, jumpCuts: true });
    expect(all.map((item) => [item.startUs, item.endUs])).toEqual([
      [us(1.7), us(2.8)],
      [us(3), us(3.3)],
      [us(7.1), us(7.7)],
      [us(8.7), us(39.8)],
    ]);
    for (let index = 1; index < all.length; index += 1) {
      expect(all[index]?.startUs ?? 0).toBeGreaterThanOrEqual(all[index - 1]?.endUs ?? Infinity);
    }
    const selected = buildRemovals(context([{ startUs: 0, endUs: 5 * S }]), {
      fillers: true,
      silence: true,
      jumpCuts: true,
    });
    expect(selected.map((item) => item.startUs)).toEqual([us(1.7), us(3)]);
    expect(buildRemovals(context(), { fillers: false, silence: false, jumpCuts: false })).toEqual(
      [],
    );
  });

  it("adds chapters at the start and after long pauses 30 s apart, titled from the words", () => {
    expect(
      buildChapterMarkers(context()).map((item) =>
        item.op === "add_chapter_marker" ? [item.atUs, item.title] : null,
      ),
    ).toEqual([
      [0, "Welcome to fractions"],
      [40 * S, "Now equivalent fractions matter"],
    ]);
  });

  it("proposes a title card, caption style, emphasis, and B-roll searches", () => {
    expect(buildTitleCard(context())).toMatchObject([
      { op: "add_title_card", startUs: 0, endUs: 3 * S, text: "Welcome to fractions" },
    ]);
    expect(buildTitleCard(context(), "Fractions 101")).toMatchObject([{ text: "Fractions 101" }]);
    expect(buildCaptionStyling(context())).toMatchObject([
      {
        op: "style_captions",
        track: "track-2",
        style: { fontSizePx: 52, backgroundColor: "#000000" },
      },
    ]);
    expect(buildEmphasis(context())).toMatchObject([
      {
        op: "add_emphasis",
        startUs: 3.4 * S,
        endUs: 5.2 * S,
        label: "Remember that the denominator",
      },
    ]);
    expect(buildBRollSuggestions(context())).toEqual([
      {
        kind: "b_roll",
        range: { startUs: 3 * S, endUs: 7 * S },
        query: "remember denominator counts",
        reason: "Footage of “remember denominator counts” could illustrate this 4.0 s explanation.",
      },
    ]);
    const noCaptions = lesson();
    noCaptions.variants[noCaptions.activeVariantId]!.tracks = noCaptions.variants[
      noCaptions.activeVariantId
    ]!.tracks.map((track) => (track.kind === "caption" ? { ...track, clips: [] } : track));
    expect(buildCaptionStyling(buildPlanningContext(noCaptions, []).context)).toEqual([]);
  });
});

describe("built-in education planner", () => {
  it("chooses builders from the request", () => {
    expect([...selectTopics("Remove the ums and uhs")]).toEqual(["fillers"]);
    expect([...selectTopics("cut dead air and add chapters")].sort()).toEqual([
      "chapters",
      "silence",
    ]);
    expect(selectTopics("Please clean up this lesson").size).toBe(8);
    expect(selectTopics("Make it go viral").size).toBe(0);
  });

  it("makes a plan that compiles without omissions, never changes the project, and applies cleanly", async () => {
    const snapshot = lesson();
    const frozen = structuredClone(snapshot);
    const built = buildPlanningContext(snapshot, []);
    const answer = await new EducationEditPlanner().propose({
      instruction: "Clean up the lesson",
      context: built.context,
      operations: {},
      signal: new AbortController().signal,
    });
    let next = 0;
    const compiled = compileDraft(answer.draft, {
      snapshot,
      context: built,
      createClipId: () => `new-${String(next++)}`,
    });
    expect(compiled.omitted).toEqual([]);
    expect(compiled.items.map((item) => item.command.type)).toEqual([
      "remove_timeline_range",
      "remove_timeline_range",
      "remove_timeline_range",
      "remove_timeline_range",
      "add_clip",
      "add_clip",
      "add_clip",
      "add_clip",
      "set_caption_clips",
    ]);
    expect(
      compiled.items.every((item) => item.reason.length > 0 && item.affectedRange !== null),
    ).toBe(true);
    expect(compiled.suggestions).toHaveLength(1);
    expect(snapshot).toEqual(frozen);

    // Applying the removals latest first takes out exactly their total duration.
    const removals = compiled.items.filter((item) => item.command.type === "remove_timeline_range");
    const removed = removals.reduce(
      (total, item) =>
        total + (item.affectedRange?.endUs ?? 0) - (item.affectedRange?.startUs ?? 0),
      0,
    );
    expect(removed).toBe(us(1.1) + us(0.3) + us(0.6) + us(31.1));
    const after = [...removals]
      .reverse()
      .reduce((state, item) => reduceEditCommand(state, item.command), snapshot);
    expect(after.variants[after.activeVariantId]?.durationUs).toBe(60 * S - removed);
  });

  it("explains what it can do when asked for something else", async () => {
    const built = buildPlanningContext(lesson(), []);
    const answer = await new EducationEditPlanner().propose({
      instruction: "Add a cinematic color grade",
      context: built.context,
      operations: {},
      signal: new AbortController().signal,
    });
    expect(() =>
      compileDraft(answer.draft, { snapshot: lesson(), context: built, createClipId: () => "x" }),
    ).toThrow(/cannot be done with the editing operations OpenCut supports/);
  });
});
