import type { EditCommandV1, ProjectSnapshotV1 } from "@opencut/contracts";
import { describe, expect, it } from "vitest";

import {
  InvalidEditCommandError,
  reduceEditCommand,
  validateEditCommand,
} from "./command-reducer.js";

const captionStyle = {
  fontFamily: "Inter",
  fontSizePx: 48,
  color: "#ffffff",
  backgroundColor: "#000000",
  align: "center",
} as const;

const transform = {
  x: 0.1,
  y: -0.2,
  scale: 1.2,
  rotationDeg: 0,
  cropTop: 0,
  cropRight: 0,
  cropBottom: 0,
  cropLeft: 0,
} as const;

function project(): ProjectSnapshotV1 {
  return {
    schemaVersion: 1,
    projectId: "project-1",
    revision: 0,
    name: "Reducer fixture",
    settings: { autosaveInactivityMs: 2_000, previewQuality: "full" },
    assets: {
      "video-asset": {
        id: "video-asset",
        kind: "video",
        sourceUri: "file:///video.mp4",
        fingerprint: "video-fingerprint",
        probe: {
          format: "mp4",
          durationUs: 20_000_000,
          sizeBytes: 1_000,
          streams: [],
        },
        proxy: null,
        availability: "available",
      },
    },
    transcripts: {},
    variants: {
      main: {
        id: "main",
        derivedFromVariantId: null,
        aspectRatio: "16:9",
        durationUs: 14_000_000,
        safeZonePreset: "youtube",
        tracks: [
          {
            id: "video-1",
            kind: "video",
            order: 0,
            rippleEnabled: true,
            clips: [
              {
                id: "clip-1",
                assetId: "video-asset",
                timelineStartUs: 0,
                timelineDurationUs: 10_000_000,
                sourceStartUs: 0,
                sourceDurationUs: 10_000_000,
                transform: null,
                gain: null,
                generatedContent: null,
              },
              {
                id: "clip-later",
                assetId: "video-asset",
                timelineStartUs: 12_000_000,
                timelineDurationUs: 2_000_000,
                sourceStartUs: 12_000_000,
                sourceDurationUs: 2_000_000,
                transform: null,
                gain: null,
                generatedContent: null,
              },
            ],
          },
          {
            id: "video-2",
            kind: "video",
            order: 1,
            rippleEnabled: true,
            clips: [],
          },
          {
            id: "caption-1",
            kind: "caption",
            order: 2,
            rippleEnabled: false,
            clips: [
              {
                id: "caption-clip",
                assetId: null,
                timelineStartUs: 1_000_000,
                timelineDurationUs: 2_000_000,
                sourceStartUs: 0,
                sourceDurationUs: 2_000_000,
                transform: null,
                gain: null,
                generatedContent: { type: "caption", text: "Before", style: captionStyle },
              },
            ],
          },
          {
            id: "graphic-1",
            kind: "graphic",
            order: 3,
            rippleEnabled: true,
            clips: [],
          },
        ],
      },
    },
    activeVariantId: "main",
    history: { cursor: 0, entries: [] },
  };
}

function apply(snapshot: ProjectSnapshotV1, command: EditCommandV1): ProjectSnapshotV1 {
  return reduceEditCommand(snapshot, command);
}

describe("clip command validation and reducers", () => {
  it("adds, trims, and splits asset-backed clips without mutating the input", () => {
    const initial = project();
    const added = apply(initial, {
      type: "add_clip",
      variantId: "main",
      trackId: "video-2",
      clip: {
        id: "added",
        assetId: "video-asset",
        timelineStartUs: 10_000_000,
        timelineDurationUs: 5_000_000,
        sourceStartUs: 0,
        sourceDurationUs: 5_000_000,
        transform: null,
        gain: null,
        generatedContent: null,
      },
    });
    const trimmed = apply(added, {
      type: "trim_clip",
      variantId: "main",
      trackId: "video-2",
      clipId: "added",
      timelineStartUs: 10_000_000,
      timelineDurationUs: 4_000_000,
      sourceStartUs: 1_000_000,
      sourceDurationUs: 4_000_000,
    });
    const split = apply(trimmed, {
      type: "split_clip",
      variantId: "main",
      trackId: "video-2",
      clipId: "added",
      splitAtUs: 12_000_000,
      rightClipId: "added-right",
    });

    expect(initial.variants.main!.tracks[1]!.clips).toEqual([]);
    expect(split.variants.main!.tracks[1]!.clips).toMatchObject([
      {
        id: "added",
        timelineStartUs: 10_000_000,
        timelineDurationUs: 2_000_000,
        sourceStartUs: 1_000_000,
        sourceDurationUs: 2_000_000,
      },
      {
        id: "added-right",
        timelineStartUs: 12_000_000,
        timelineDurationUs: 2_000_000,
        sourceStartUs: 3_000_000,
        sourceDurationUs: 2_000_000,
      },
    ]);
    expect(split.variants.main!.durationUs).toBe(14_000_000);
    expect(split.assets).toBe(initial.assets);
  });

  it("moves, duplicates, and deletes clips across compatible tracks", () => {
    const initial = project();
    const moved = apply(initial, {
      type: "move_clip",
      variantId: "main",
      sourceTrackId: "video-1",
      targetTrackId: "video-2",
      clipId: "clip-1",
      timelineStartUs: 2_000_000,
    });
    const duplicated = apply(moved, {
      type: "duplicate_clip",
      variantId: "main",
      sourceTrackId: "video-2",
      targetTrackId: "video-1",
      clipId: "clip-1",
      duplicateClipId: "clip-copy",
      timelineStartUs: 0,
    });
    const deleted = apply(duplicated, {
      type: "delete_clip",
      variantId: "main",
      trackId: "video-2",
      clipId: "clip-1",
    });

    expect(deleted.variants.main!.tracks[0]!.clips.map((clip) => clip.id)).toEqual([
      "clip-later",
      "clip-copy",
    ]);
    expect(deleted.variants.main!.tracks[1]!.clips).toEqual([]);
    expect(initial.variants.main!.tracks[0]!.clips[0]!.timelineStartUs).toBe(0);
  });

  it("rejects unknown assets, incompatible tracks, duplicate ids, and boundary splits", () => {
    const snapshot = project();
    const unknownAsset = validateEditCommand(snapshot, {
      type: "add_clip",
      variantId: "main",
      trackId: "video-2",
      clip: {
        ...snapshot.variants.main!.tracks[0]!.clips[0]!,
        id: "unknown-asset-clip",
        assetId: "missing",
      },
    });
    const incompatibleMove = validateEditCommand(snapshot, {
      type: "move_clip",
      variantId: "main",
      sourceTrackId: "video-1",
      targetTrackId: "caption-1",
      clipId: "clip-1",
      timelineStartUs: 0,
    });
    const boundarySplit = validateEditCommand(snapshot, {
      type: "split_clip",
      variantId: "main",
      trackId: "video-1",
      clipId: "clip-1",
      splitAtUs: 0,
      rightClipId: "clip-1",
    });

    expect(unknownAsset.valid).toBe(false);
    expect(incompatibleMove.valid).toBe(false);
    expect(boundarySplit).toMatchObject({ valid: false });
    expect(() =>
      apply(snapshot, {
        type: "delete_clip",
        variantId: "main",
        trackId: "video-1",
        clipId: "missing",
      }),
    ).toThrow(InvalidEditCommandError);
  });
});

describe("caption, range, and layout reducers", () => {
  it("updates caption content and timing independently", () => {
    const initial = project();
    const result = apply(initial, {
      type: "update_caption",
      variantId: "main",
      trackId: "caption-1",
      clipId: "caption-clip",
      text: "After",
      range: { startUs: 2_000_000, endUs: 5_000_000 },
      style: { ...captionStyle, align: "left" },
    });

    expect(result.variants.main!.tracks[2]!.clips[0]).toMatchObject({
      timelineStartUs: 2_000_000,
      timelineDurationUs: 3_000_000,
      sourceStartUs: 0,
      sourceDurationUs: 3_000_000,
      generatedContent: { type: "caption", text: "After", style: { align: "left" } },
    });
    expect(initial.variants.main!.tracks[2]!.clips[0]!.generatedContent).toMatchObject({
      text: "Before",
    });
  });

  it("removes a half-open range from ripple tracks and leaves non-ripple tracks unchanged", () => {
    const initial = project();
    const result = apply(initial, {
      type: "remove_timeline_range",
      variantId: "main",
      range: { startUs: 3_000_000, endUs: 5_000_000 },
    });
    const videoClips = result.variants.main!.tracks[0]!.clips;

    expect(videoClips).toMatchObject([
      {
        id: "clip-1",
        timelineStartUs: 0,
        timelineDurationUs: 3_000_000,
        sourceStartUs: 0,
        sourceDurationUs: 3_000_000,
      },
      {
        timelineStartUs: 3_000_000,
        timelineDurationUs: 5_000_000,
        sourceStartUs: 5_000_000,
        sourceDurationUs: 5_000_000,
      },
      {
        id: "clip-later",
        timelineStartUs: 10_000_000,
      },
    ]);
    expect(videoClips[1]!.id).toContain("~range-3000000-5000000");
    expect(result.variants.main!.tracks[2]!.clips).toEqual(initial.variants.main!.tracks[2]!.clips);
    expect(result.variants.main!.durationUs).toBe(12_000_000);
  });

  it("applies complete visual layouts and updates aspect ratio safe zones", () => {
    const initial = project();
    const laidOut = apply(initial, {
      type: "apply_layout_template",
      variantId: "main",
      templateId: "vertical-focus",
      clipIds: ["clip-1", "caption-clip"],
      transforms: { "clip-1": transform, "caption-clip": { ...transform, y: 0.5 } },
    });
    const vertical = apply(laidOut, {
      type: "set_aspect_ratio",
      variantId: "main",
      aspectRatio: "9:16",
    });

    expect(vertical.variants.main!.tracks[0]!.clips[0]!.transform).toEqual(transform);
    expect(vertical.variants.main!.tracks[2]!.clips[0]!.transform).toEqual({
      ...transform,
      y: 0.5,
    });
    expect(vertical.variants.main).toMatchObject({
      aspectRatio: "9:16",
      safeZonePreset: "tiktok",
      durationUs: 14_000_000,
    });

    expect(
      validateEditCommand(initial, {
        type: "apply_layout_template",
        variantId: "main",
        templateId: "incomplete",
        clipIds: ["clip-1"],
        transforms: {},
      }).valid,
    ).toBe(false);
  });
});

describe("variant reducer", () => {
  it("creates and activates an independent derived variant while preserving timing", () => {
    const initial = project();
    const result = apply(initial, {
      type: "create_variant",
      sourceVariantId: "main",
      variantId: "vertical",
      aspectRatio: "9:16",
      name: "Vertical",
    });

    expect(result.activeVariantId).toBe("vertical");
    expect(result.variants.vertical).toMatchObject({
      id: "vertical",
      derivedFromVariantId: "main",
      aspectRatio: "9:16",
      safeZonePreset: "tiktok",
      durationUs: 14_000_000,
    });
    expect(result.variants.vertical!.tracks).toEqual(initial.variants.main!.tracks);
    // Unchanged tracks are shared; edits clone the variant they change (see layout tests).
    expect(result.variants.vertical!.tracks).toBe(initial.variants.main!.tracks);
    expect(result.variants.main).toBe(initial.variants.main);
  });
});
