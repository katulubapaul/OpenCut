import type { ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { reduceEditCommand, validateProject } from "@opencut/timeline-core";
import { describe, expect, it } from "vitest";

import { sequentialIds } from "../test-support/fake-service.js";
import { buildInsertCard, buildLessonTemplate, NEW_CARDS } from "./lesson-cards.js";
import { activeVariantOf } from "./timeline-edits.js";

const S = 1_000_000;

/** A 20 s lesson with its sound on an audio track, and a caption over 4-8 s. */
function lesson(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("cards");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "rec",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 20 * S },
  });
  builder.withTrack("video", { id: "v" });
  builder.withTrack("audio", { id: "a" });
  builder.withTrack("caption", { id: "c" });
  for (const track of ["v", "a"]) {
    builder.withClip(track, "rec", {
      id: `${track}1`,
      timelineStartUs: 0,
      timelineDurationUs: 20 * S,
      sourceStartUs: 0,
      sourceDurationUs: 20 * S,
      gain: 1,
    });
  }
  builder.withClip("c", null, {
    id: "cap",
    timelineStartUs: 4 * S,
    timelineDurationUs: 4 * S,
    generatedContent: {
      type: "caption",
      text: "Now watch",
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

const apply = (snapshot: ProjectSnapshotV1, commands: Parameters<typeof reduceEditCommand>[1][]) =>
  commands.reduce((current, command) => reduceEditCommand(current, command), snapshot);

const spans = (snapshot: ProjectSnapshotV1, trackId: string) =>
  activeVariantOf(snapshot)!
    .tracks.find((track) => track.id === trackId)!
    .clips.map((clip) => [
      clip.timelineStartUs / S,
      (clip.timelineStartUs + clip.timelineDurationUs) / S,
      clip.sourceStartUs / S,
    ])
    .sort((x, y) => x[0]! - y[0]!);

describe("lesson cards", () => {
  it("pauses the lesson at the playhead for the card", () => {
    const snapshot = lesson();
    const built = buildInsertCard(snapshot, NEW_CARDS.pause, 6 * S, sequentialIds("k"));
    if (!built.ok) throw new Error(built.reason);
    const after = apply(snapshot, built.commands);
    expect(validateProject(after).success).toBe(true);
    // Picture and sound stop at 6 s and carry on from the same place 10 s later.
    expect(spans(after, "v")).toEqual([
      [0, 6, 0],
      [16, 30, 6],
    ]);
    expect(spans(after, "a")).toEqual([
      [0, 6, 0],
      [16, 30, 6],
    ]);
    // The caption is cut too, so it does not show over the card.
    expect(spans(after, "c").map(([from, to]) => [from, to])).toEqual([
      [4, 6],
      [16, 18],
    ]);
    const card = activeVariantOf(after)!
      .tracks.flatMap((track) => track.clips)
      .find((clip) => clip.id === built.cards[0]!.clipId)!;
    expect(card).toMatchObject({
      timelineStartUs: 6 * S,
      timelineDurationUs: 10 * S,
      generatedContent: { shape: "card", x1: 0, y1: 0, x2: 1, y2: 1, card: { kind: "pause" } },
    });
  });

  it("makes a lesson: goals first, then the lesson, a recap and a quiz", () => {
    const snapshot = lesson();
    const built = buildLessonTemplate(snapshot, sequentialIds("t"));
    if (!built.ok) throw new Error(built.reason);
    const after = apply(snapshot, built.commands);
    expect(validateProject(after).success).toBe(true);
    const cards = activeVariantOf(after)!
      .tracks.flatMap((track) => track.clips)
      .filter((clip) => clip.generatedContent?.type === "annotation")
      .map((clip) => [
        clip.generatedContent?.type === "annotation" ? clip.generatedContent.card?.title : "",
        clip.timelineStartUs / S,
        clip.timelineDurationUs / S,
      ]);
    expect(cards).toEqual([
      ["In this lesson you will learn", 0, 6],
      ["What we learned", 26, 6],
      ["Quick check: which is right?", 32, 8],
    ]);
    expect(spans(after, "v")).toEqual([[6, 26, 0]]);
    expect(built.cards).toHaveLength(3);
  });
});
