import { describe, expect, it } from "vitest";

import {
  DomainValidationError,
  createClip,
  createProject,
  createSourceAsset,
  createTimeRange,
  createTimeUs,
  createTimelineVariant,
  createTrack,
  validateProject,
} from "./domain-models.js";

const asset = {
  id: "asset-1",
  kind: "video",
  sourceUri: "file:///project/media/lesson.mp4",
  fingerprint: "sha256:lesson",
  probe: {
    format: "mp4",
    durationUs: 5_000_000,
    sizeBytes: 1_024,
    streams: [
      {
        index: 0,
        kind: "video",
        codec: "h264",
        durationUs: 5_000_000,
        width: 1_920,
        height: 1_080,
        frameRate: 30,
        sampleRate: null,
        channels: null,
      },
    ],
  },
  proxy: null,
  availability: "available",
} as const;

const clip = {
  id: "clip-1",
  assetId: "asset-1",
  timelineStartUs: 0,
  timelineDurationUs: 1_000_000,
  sourceStartUs: 0,
  sourceDurationUs: 1_000_000,
  transform: null,
  gain: null,
  generatedContent: null,
} as const;

const track = {
  id: "track-1",
  kind: "video",
  order: 0,
  rippleEnabled: true,
  clips: [clip],
} as const;

const variant = {
  id: "variant-1",
  derivedFromVariantId: null,
  aspectRatio: "16:9",
  durationUs: 1_000_000,
  tracks: [track],
  safeZonePreset: "youtube",
} as const;

const project = {
  schemaVersion: 1,
  projectId: "project-1",
  revision: 0,
  name: "Lesson",
  settings: { autosaveInactivityMs: 2_000, previewQuality: "full" },
  assets: { "asset-1": asset },
  transcripts: {},
  variants: { "variant-1": variant },
  activeVariantId: "variant-1",
  history: { cursor: 0, entries: [] },
} as const;

describe("integer-microsecond and half-open range models", () => {
  it("accepts non-negative safe integer microseconds and positive half-open ranges", () => {
    expect(createTimeUs(0)).toBe(0);
    expect(createTimeUs(Number.MAX_SAFE_INTEGER)).toBe(Number.MAX_SAFE_INTEGER);
    expect(createTimeRange(10, 11)).toEqual({ startUs: 10, endUs: 11 });
  });

  it("rejects fractional, negative, unsafe, empty, and reversed times", () => {
    for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => createTimeUs(value)).toThrow(DomainValidationError);
    }
    expect(() => createTimeRange(10, 10)).toThrow(DomainValidationError);
    expect(() => createTimeRange(10, 9)).toThrow(DomainValidationError);
  });
});

describe("immutable timeline entities", () => {
  it("creates deeply frozen copies without freezing caller-owned objects", () => {
    const input = structuredClone(project);
    const immutable = createProject(input);

    expect(immutable).toEqual(project);
    expect(immutable).not.toBe(input);
    expect(Object.isFrozen(immutable)).toBe(true);
    expect(Object.isFrozen(immutable.assets["asset-1"]?.probe.streams)).toBe(true);
    expect(Object.isFrozen(immutable.variants["variant-1"]?.tracks[0]?.clips[0])).toBe(true);
    expect(Object.isFrozen(input)).toBe(false);
  });

  it("creates each contract-backed entity through its focused factory", () => {
    expect(createSourceAsset(asset)).toEqual(asset);
    expect(createClip(clip)).toEqual(clip);
    expect(createTrack(track)).toEqual(track);
    expect(createTimelineVariant(variant)).toEqual(variant);
  });

  it("requires every Clip to use exactly one asset or generated content source", () => {
    expect(() => createClip({ ...clip, assetId: null })).toThrow(/exactly one content source/);
    expect(() =>
      createClip({
        ...clip,
        generatedContent: {
          type: "emphasis",
          label: "Important",
        },
      }),
    ).toThrow(/exactly one content source/);
  });

  it("rejects duplicate IDs, misplaced generated content, and overflowing intervals", () => {
    expect(() => createTrack({ ...track, clips: [clip, clip] })).toThrow(/Duplicate Clip id/);
    expect(() =>
      createTrack({
        ...track,
        clips: [
          {
            ...clip,
            assetId: null,
            generatedContent: {
              type: "caption",
              text: "Caption",
              style: {
                fontFamily: "Inter",
                fontSizePx: 48,
                color: "#fff",
                backgroundColor: null,
                align: "center",
              },
            },
          },
        ],
      }),
    ).toThrow(/caption Track/);
    expect(() =>
      createClip({
        ...clip,
        timelineStartUs: Number.MAX_SAFE_INTEGER,
        timelineDurationUs: 1,
      }),
    ).toThrow(/safe integer/);
  });

  it("keeps aspect ratio, Safe Zone, duration, and derivation invariants consistent", () => {
    expect(() => createTimelineVariant({ ...variant, safeZonePreset: "tiktok" })).toThrow(
      /youtube Safe Zone/,
    );
    expect(() => createTimelineVariant({ ...variant, durationUs: 999_999 })).toThrow(
      /contain every Clip/,
    );
    expect(() => createTimelineVariant({ ...variant, derivedFromVariantId: "variant-1" })).toThrow(
      /cannot derive from itself/,
    );
  });
});

describe("Project aggregate invariants", () => {
  it("accepts an initialized empty Timeline", () => {
    const emptyVariant = { ...variant, durationUs: 0, tracks: [] };
    expect(
      createProject({
        ...project,
        assets: {},
        variants: { "variant-1": emptyVariant },
      }),
    ).toMatchObject({ activeVariantId: "variant-1" });
  });

  it("rejects missing references, incompatible Tracks, and out-of-bounds source ranges", () => {
    expect(() => createProject({ ...project, assets: {} })).toThrow(/missing Source Asset/);
    expect(() =>
      createProject({
        ...project,
        variants: {
          "variant-1": {
            ...variant,
            tracks: [{ ...track, kind: "caption" }],
          },
        },
      }),
    ).toThrow(/not compatible with a caption Track/);
    expect(() =>
      createProject({
        ...project,
        variants: {
          "variant-1": {
            ...variant,
            tracks: [
              {
                ...track,
                clips: [{ ...clip, sourceStartUs: 4_500_000, sourceDurationUs: 1_000_000 }],
              },
            ],
          },
        },
      }),
    ).toThrow(/exceeds Source Asset/);
  });

  it("rejects mismatched record identities, missing active variants, and derivation cycles", () => {
    expect(() => createProject({ ...project, assets: { wrong: asset } })).toThrow(
      /record key must match its id/,
    );
    expect(() => createProject({ ...project, activeVariantId: "missing" })).toThrow(/must exist/);

    const secondVariant = {
      ...variant,
      id: "variant-2",
      derivedFromVariantId: "variant-1",
    };
    expect(() =>
      createProject({
        ...project,
        variants: {
          "variant-1": { ...variant, derivedFromVariantId: "variant-2" },
          "variant-2": secondVariant,
        },
      }),
    ).toThrow(/must not contain a cycle/);
  });

  it("returns all validation failures without exposing a partially valid Project", () => {
    const result = validateProject({ ...project, activeVariantId: "missing" });

    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.issues).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: "invariant",
            path: ["activeVariantId"],
          }),
        ]),
      );
    }
  });
});
