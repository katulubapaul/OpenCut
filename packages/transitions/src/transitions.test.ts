import { execFileSync } from "node:child_process";

import type { ProjectSnapshotV1 } from "@opencut/contracts";
import { ProjectBuilder } from "@opencut/test-fixtures/builders";
import { MEDIA_FIXTURES } from "@opencut/test-fixtures/media";
import { describe, expect, it } from "vitest";

import {
  cutsOf,
  fitDuration,
  headHandleUs,
  maxCutTransitionUs,
  maxEdgeTransitionUs,
  searchTransitions,
  tailHandleUs,
  TRANSITION_GROUPS,
  TRANSITION_KINDS,
  transitionKind,
} from "./index.js";

/** `xfade` transitions in FFmpeg 7.0 (`ffmpeg -h filter=xfade`), apart from custom. */
const FFMPEG_7_XFADE = new Set(
  (
    "fade wipeleft wiperight wipeup wipedown slideleft slideright slideup slidedown circlecrop " +
    "rectcrop distance fadeblack fadewhite radial smoothleft smoothright smoothup smoothdown " +
    "circleopen circleclose vertopen vertclose horzopen horzclose dissolve pixelize diagtl " +
    "diagtr diagbl diagbr hlslice hrslice vuslice vdslice hblur fadegrays wipetl wipetr wipebl " +
    "wipebr squeezeh squeezev zoomin fadefast fadeslow hlwind hrwind vuwind vdwind coverleft " +
    "coverright coverup coverdown revealleft revealright revealup revealdown"
  ).split(" "),
);

describe("Transition catalogue", () => {
  it("offers every kind of Requirement 1.1 once, each rendered by an FFmpeg 7 xfade", () => {
    expect(TRANSITION_KINDS).toHaveLength(58);
    expect(new Set(TRANSITION_KINDS.map((info) => info.id)).size).toBe(58);
    expect(new Set(TRANSITION_KINDS.map((info) => info.xfade)).size).toBe(58);
    for (const info of TRANSITION_KINDS) {
      expect(FFMPEG_7_XFADE.has(info.xfade), info.id).toBe(true);
      expect(info.name.length).toBeGreaterThan(0);
    }
    const counts = Object.fromEntries(
      TRANSITION_GROUPS.map((group) => [
        group.id,
        TRANSITION_KINDS.filter((info) => info.group === group.id).length,
      ]),
    );
    expect(counts).toEqual({
      fades: 8,
      wipes: 8,
      slides: 12,
      smooth: 4,
      shapes: 13,
      slices: 8,
      effects: 5,
    });
  });

  it("names only transitions the installed FFmpeg has, when FFmpeg is available", () => {
    let help: string;
    try {
      help = execFileSync("ffmpeg", ["-hide_banner", "-h", "filter=xfade"], { encoding: "utf8" });
    } catch {
      return; // FFmpeg is not installed here; the pinned list above still applies.
    }
    for (const info of TRANSITION_KINDS) {
      expect(new RegExp(`\\b${info.xfade}\\b`).test(help), info.xfade).toBe(true);
    }
  });

  it("finds kinds by name and group", () => {
    expect(transitionKind("wipe_left")?.xfade).toBe("wipeleft");
    expect(transitionKind("nope")).toBeUndefined();
    expect(searchTransitions("wipe left").map((info) => info.id)).toEqual([
      "wipe_left",
      "wipe_tl",
      "wipe_bl",
    ]);
    expect(searchTransitions("CIRCLE").map((info) => info.id)).toEqual([
      "circle_crop",
      "circle_open",
      "circle_close",
    ]);
    expect(searchTransitions("", "smooth")).toHaveLength(4);
    expect(searchTransitions("left", "slides").map((info) => info.id)).toEqual([
      "slide_left",
      "cover_left",
      "reveal_left",
    ]);
  });
});

/** A 10 s video: clip a shows 2-4 s at 0-2 s, clip b shows 6-7 s at 2-3 s, clip c at 5 s. */
function project(): ProjectSnapshotV1 {
  const builder = new ProjectBuilder("cuts");
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, {
    id: "lecture",
    kind: "video",
    probe: { ...MEDIA_FIXTURES.youtubeImage.expectedProbe, durationUs: 10_000_000 },
  });
  builder.withAsset(MEDIA_FIXTURES.youtubeImage, { id: "still" });
  builder.withTrack("video", { id: "v1" });
  const clip = (
    id: string,
    start: number,
    duration: number,
    sourceStart: number,
    sourceDuration = duration,
  ) =>
    builder.withClip("v1", "lecture", {
      id,
      timelineStartUs: start,
      timelineDurationUs: duration,
      sourceStartUs: sourceStart,
      sourceDurationUs: sourceDuration,
    });
  clip("a", 0, 2_000_000, 2_000_000);
  clip("b", 2_000_000, 1_000_000, 6_000_000);
  clip("c", 5_000_000, 1_000_000, 9_500_000, 500_000);
  return builder.build();
}

describe("Cuts and Handles", () => {
  it("finds Cuts only where Clips touch", () => {
    const snapshot = project();
    const v1 = snapshot.variants[snapshot.activeVariantId]?.tracks.find((item) => item.id === "v1");
    if (v1 === undefined) throw new Error("No track");
    expect(cutsOf(v1)).toEqual([
      { trackId: "v1", fromClipId: "a", toClipId: "b", atUs: 2_000_000 },
    ]);
  });

  it("measures Handles in Timeline time and limits Transitions by them and by Clip length", () => {
    const snapshot = project();
    const clips = Object.fromEntries(
      (snapshot.variants[snapshot.activeVariantId]?.tracks ?? [])
        .flatMap((track) => track.clips)
        .map((clip) => [clip.id, clip]),
    );
    const { a, b, c } = clips;
    if (a === undefined || b === undefined || c === undefined) throw new Error("Clips missing");
    const lecture = snapshot.assets["lecture"];
    // a ends at source 4 s of 10 s: 6 s after; b starts at source 6 s.
    expect(tailHandleUs(a, lecture)).toBe(6_000_000);
    expect(headHandleUs(b, lecture)).toBe(6_000_000);
    // c plays at half speed (0.5 s of source over 1 s) and ends at the end of the file;
    // the 9.5 s of source before it last 19 s of Timeline time at that speed.
    expect(tailHandleUs(c, lecture)).toBe(0);
    expect(headHandleUs(c, lecture)).toBe(19_000_000);
    // Limited by the shorter Clip (b, 1 s).
    expect(maxCutTransitionUs(a, b, snapshot.assets)).toBe(1_000_000);
    // Limited by c's missing tail Handle.
    expect(maxCutTransitionUs(c, b, snapshot.assets)).toBe(0);
    expect(maxEdgeTransitionUs(b)).toBe(500_000);
    // Stills never run out of frames.
    const still = { ...a, assetId: "still" };
    expect(tailHandleUs(still, snapshot.assets["still"])).toBe(Number.POSITIVE_INFINITY);
  });

  it("fits a requested duration and says when it was shortened", () => {
    expect(fitDuration(500_000, 1_000_000)).toEqual({
      durationUs: 500_000,
      limited: false,
      maxUs: 1_000_000,
    });
    expect(fitDuration(1_500_001, 1_000_000)).toEqual({
      durationUs: 1_000_000,
      limited: true,
      maxUs: 1_000_000,
    });
    // Durations are even, so both halves are whole microseconds.
    expect(fitDuration(333_333, 1_000_000).durationUs).toBe(333_332);
  });
});
