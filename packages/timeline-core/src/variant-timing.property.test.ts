import {
  ProjectSnapshotV1Schema,
  type ClipV1,
  type EditCommandV1,
  type ProjectSnapshotV1,
  type TimelineVariantV1,
} from "@opencut/contracts";
import { MEDIA_FIXTURES, ProjectBuilder } from "@opencut/test-fixtures";
import * as fc from "fast-check";
import { describe, expect, it } from "vitest";

import { InvalidEditCommandError, reduceEditCommand } from "./command-reducer.js";
import { buildLayoutCommand, templatesFor } from "./layout-templates.js";
import { buildReframeCommand, planReframe } from "./reframing.js";
import { sourceAspect } from "./layout-templates.js";

/*
 * Design Property 10: Aspect-Ratio Conversion Preserves Timing and Origin (Requirements
 * 6.1, 6.3).
 *
 * For every valid Project variant, conversion between 16:9 and 9:16 shall create a
 * distinct editable variant, preserve the original variant unchanged, and preserve
 * Timeline duration and source-time intervals for every unchanged Clip.
 *
 * Generated Projects have video, graphic, caption, and audio tracks with 0–4 clips each,
 * random transforms, 16:9 or 9:16 pictures, and either orientation. Each case converts
 * the active variant, then edits the new version with a generated mix of layout
 * templates, reframing, canvas changes, version switches, and timing edits (move, trim,
 * delete) on chosen clips; finally it converts back. Every input snapshot is deeply
 * frozen, so any edit that wrote into the shared structure of another version would
 * throw.
 *
 * Checked at every step: the original variant equals its value before conversion; the
 * new variant has a new id, the other orientation (until a canvas change), the original
 * as its origin, and valid contents; every clip no timing edit touched keeps its
 * Timeline start and duration and its source start and duration; duration matches the
 * original while no timing edit happened, and always equals the latest clip end.
 */

const S = 1_000_000;
const PROPERTY_TIMEOUT_MS = 60_000;

function deepFreeze<T>(value: T): T {
  if (typeof value !== "object" || value === null || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

// JSON has no -0, so generated numbers avoid it; snapshots are stored as JSON.
const unit = (min: number, max: number) =>
  fc.double({ min, max, noNaN: true }).map((value) => value + 0);

const transform = fc.option(
  fc.record({
    x: unit(-0.5, 0.5),
    y: unit(-0.5, 0.5),
    scale: unit(0.1, 3),
    rotationDeg: fc.constantFrom(0, 90, -15),
    cropTop: fc.constantFrom(0, 0.1),
    cropRight: fc.constantFrom(0, 0.2),
    cropBottom: fc.constantFrom(0, 0.1),
    cropLeft: fc.constantFrom(0, 0.05),
  }),
  { nil: null },
);

const clipSpec = fc.record({
  gapUs: fc.integer({ min: 0, max: 3 * S }),
  durationUs: fc.integer({ min: 100_000, max: 4 * S }),
  sourceStartUs: fc.integer({ min: 0, max: S }),
  transform,
});

const projectSpec = fc.record({
  seed: fc.nat({ max: 1_000_000 }),
  aspectRatio: fc.constantFrom("16:9" as const, "9:16" as const),
  picture: fc.constantFrom("wide" as const, "tall" as const),
  video: fc.array(clipSpec, { maxLength: 4 }),
  graphic: fc.array(clipSpec, { maxLength: 3 }),
  caption: fc.array(clipSpec, { maxLength: 4 }),
  audio: fc.array(clipSpec, { maxLength: 3 }),
});

type ProjectSpec = typeof projectSpec extends fc.Arbitrary<infer T> ? T : never;

function buildProject(spec: ProjectSpec): ProjectSnapshotV1 {
  const builder = new ProjectBuilder(`variant-${String(spec.seed)}`);
  const media = spec.picture === "wide" ? MEDIA_FIXTURES.youtubeImage : MEDIA_FIXTURES.tiktokImage;
  const picture = builder.withAsset(media, {
    id: "picture",
    probe: { ...media.expectedProbe, durationUs: 30 * S },
  });
  const sound = builder.withAsset(MEDIA_FIXTURES.spokenAudio, {
    id: "sound",
    probe: { ...MEDIA_FIXTURES.spokenAudio.expectedProbe, durationUs: 30 * S },
  });
  const style = {
    fontFamily: "sans-serif",
    fontSizePx: 40,
    color: "#fff",
    backgroundColor: null,
    align: "center" as const,
  };
  for (const kind of ["video", "graphic", "caption", "audio"] as const) {
    const track = builder.withTrack(kind, { id: `${kind}-track` });
    let cursor = 0;
    spec[kind].forEach((clip, index) => {
      const start = cursor + clip.gapUs;
      cursor = start + clip.durationUs;
      builder.withClip(
        track.id,
        kind === "video" ? picture.id : kind === "audio" ? sound.id : null,
        {
          id: `${kind}-${String(index)}`,
          timelineStartUs: start,
          timelineDurationUs: clip.durationUs,
          sourceStartUs: kind === "video" || kind === "audio" ? clip.sourceStartUs : 0,
          sourceDurationUs: clip.durationUs,
          transform: kind === "audio" ? null : clip.transform,
          generatedContent:
            kind === "caption"
              ? { type: "caption", text: `Line ${String(index)}`, style }
              : kind === "graphic"
                ? { type: "text", text: `Title ${String(index)}`, style }
                : null,
        },
      );
    });
  }
  const snapshot = builder.build() as ProjectSnapshotV1;
  if (spec.aspectRatio === "16:9") return snapshot;
  return reduceEditCommand(snapshot, {
    type: "set_aspect_ratio",
    variantId: snapshot.activeVariantId,
    aspectRatio: "9:16",
  });
}

type Step =
  | {
      readonly type: "layout";
      readonly template: number;
      readonly main: number;
      readonly presenter: number;
      readonly captions: boolean;
    }
  | {
      readonly type: "reframe";
      readonly clip: number;
      readonly x: number;
      readonly y: number;
      readonly lost: boolean;
    }
  | { readonly type: "canvas" }
  | { readonly type: "switch" }
  | { readonly type: "move"; readonly clip: number; readonly startUs: number }
  | { readonly type: "trim"; readonly clip: number; readonly percent: number }
  | { readonly type: "delete"; readonly clip: number };

const pick = fc.nat({ max: 1_000 });
const step: fc.Arbitrary<Step> = fc.oneof(
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant("layout" as const),
      template: pick,
      main: pick,
      presenter: pick,
      captions: fc.boolean(),
    }),
  },
  {
    weight: 3,
    arbitrary: fc.record({
      type: fc.constant("reframe" as const),
      clip: pick,
      x: unit(0, 1),
      y: unit(0, 1),
      lost: fc.boolean(),
    }),
  },
  { weight: 1, arbitrary: fc.constant({ type: "canvas" as const }) },
  { weight: 1, arbitrary: fc.constant({ type: "switch" as const }) },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant("move" as const),
      clip: pick,
      startUs: fc.integer({ min: 0, max: 30 * S }),
    }),
  },
  {
    weight: 1,
    arbitrary: fc.record({
      type: fc.constant("trim" as const),
      clip: pick,
      percent: fc.integer({ min: 1, max: 90 }),
    }),
  },
  { weight: 1, arbitrary: fc.record({ type: fc.constant("delete" as const), clip: pick }) },
);

function clipsOf(variant: TimelineVariantV1): { trackId: string; kind: string; clip: ClipV1 }[] {
  return variant.tracks.flatMap((track) =>
    track.clips.map((clip) => ({ trackId: track.id, kind: track.kind, clip })),
  );
}

const timing = (clip: ClipV1) => [
  clip.timelineStartUs,
  clip.timelineDurationUs,
  clip.sourceStartUs,
  clip.sourceDurationUs,
];

/** The edit a step makes on the new variant, and which clip's timing it changes. */
function commandFor(
  snapshot: ProjectSnapshotV1,
  variantId: string,
  originalId: string,
  item: Step,
): { command: EditCommandV1; timingOf: string | null } | null {
  const variant = snapshot.variants[variantId]!;
  const all = clipsOf(variant);
  const visual = all.filter((entry) => entry.kind === "video" || entry.kind === "graphic");
  const choose = <T>(list: readonly T[], index: number) =>
    list.length === 0 ? undefined : list[index % list.length];
  switch (item.type) {
    case "layout": {
      const template = choose(templatesFor(variant.aspectRatio), item.template);
      const main = choose(visual, item.main);
      if (template === undefined || main === undefined) return null;
      const others = visual.filter((entry) => entry.clip.id !== main.clip.id);
      const presenter = template.roles.includes("presenter")
        ? choose(others, item.presenter)
        : undefined;
      if (template.roles.includes("presenter") && presenter === undefined) return null;
      return {
        command: buildLayoutCommand(snapshot, variantId, template.id, {
          main: [main.clip.id],
          ...(presenter === undefined ? {} : { presenter: [presenter.clip.id] }),
          captions: item.captions
            ? all.filter((entry) => entry.kind === "caption").map((entry) => entry.clip.id)
            : [],
        }),
        timingOf: null,
      };
    }
    case "reframe": {
      const target = choose(visual, item.clip);
      if (target === undefined) return null;
      const { clip } = target;
      const point = { x: item.x, y: item.y };
      const result = planReframe({
        variant,
        clip,
        sourceAspect: sourceAspect(snapshot, clip),
        designated: { point, atSourceUs: clip.sourceStartUs },
        samples: [
          { sourceUs: clip.sourceStartUs, point },
          {
            sourceUs: clip.sourceStartUs + Math.floor(clip.sourceDurationUs / 2),
            point: item.lost ? null : point,
          },
        ],
        method: "tracked",
      });
      return { command: buildReframeCommand(variantId, clip.id, result), timingOf: null };
    }
    case "canvas":
      return {
        command: {
          type: "set_aspect_ratio",
          variantId,
          aspectRatio: variant.aspectRatio === "16:9" ? "9:16" : "16:9",
        },
        timingOf: null,
      };
    case "switch":
      return {
        command: {
          type: "select_variant",
          variantId: snapshot.activeVariantId === variantId ? originalId : variantId,
        },
        timingOf: null,
      };
    case "move": {
      const target = choose(all, item.clip);
      if (target === undefined) return null;
      return {
        command: {
          type: "move_clip",
          variantId,
          sourceTrackId: target.trackId,
          targetTrackId: target.trackId,
          clipId: target.clip.id,
          timelineStartUs: item.startUs,
        },
        timingOf: target.clip.id,
      };
    }
    case "trim": {
      const target = choose(all, item.clip);
      if (target === undefined) return null;
      const { clip } = target;
      const cut = Math.max(1, Math.floor((clip.timelineDurationUs * item.percent) / 100));
      if (cut >= clip.timelineDurationUs) return null;
      return {
        command: {
          type: "trim_clip",
          variantId,
          trackId: target.trackId,
          clipId: clip.id,
          timelineStartUs: clip.timelineStartUs,
          timelineDurationUs: clip.timelineDurationUs - cut,
          sourceStartUs: clip.sourceStartUs,
          sourceDurationUs: clip.sourceDurationUs - cut,
        },
        timingOf: clip.id,
      };
    }
    case "delete": {
      const target = choose(all, item.clip);
      if (target === undefined) return null;
      return {
        command: {
          type: "delete_clip",
          variantId,
          trackId: target.trackId,
          clipId: target.clip.id,
        },
        timingOf: target.clip.id,
      };
    }
  }
}

describe("Property 10: Aspect-Ratio Conversion Preserves Timing and Origin", () => {
  it(
    "keeps the original variant and the timing of every unchanged clip through conversion and edits",
    () => {
      fc.assert(
        fc.property(projectSpec, fc.array(step, { maxLength: 10 }), (spec, steps) => {
          let snapshot = deepFreeze(buildProject(spec));
          const originalId = snapshot.activeVariantId;
          const original = structuredClone(snapshot.variants[originalId]!);
          const target = original.aspectRatio === "16:9" ? "9:16" : "16:9";

          snapshot = deepFreeze(
            reduceEditCommand(snapshot, {
              type: "create_variant",
              sourceVariantId: originalId,
              variantId: "converted",
              aspectRatio: target,
              name: target === "9:16" ? "TikTok" : "YouTube",
            }),
          );
          const converted = snapshot.variants["converted"]!;
          expect(converted).toMatchObject({
            id: "converted",
            derivedFromVariantId: originalId,
            aspectRatio: target,
          });
          expect(converted.safeZonePreset).toBe(target === "9:16" ? "tiktok" : "youtube");
          expect(snapshot.activeVariantId).toBe("converted");

          const changed = new Set<string>();
          let canvasChanged = false;
          const check = () => {
            expect(ProjectSnapshotV1Schema.safeParse(snapshot).success).toBe(true);
            expect(snapshot.variants[originalId]).toEqual(original);
            const variant = snapshot.variants["converted"]!;
            expect(variant.derivedFromVariantId).toBe(originalId);
            if (!canvasChanged) expect(variant.aspectRatio).toBe(target);
            const before = new Map(clipsOf(original).map((entry) => [entry.clip.id, entry.clip]));
            for (const { clip } of clipsOf(variant)) {
              if (changed.has(clip.id)) continue;
              const source = before.get(clip.id);
              expect(source, `clip ${clip.id}`).toBeDefined();
              expect(timing(clip)).toEqual(timing(source!));
            }
            const ends = clipsOf(variant).map(
              ({ clip }) => clip.timelineStartUs + clip.timelineDurationUs,
            );
            expect(variant.durationUs).toBe(Math.max(0, ...ends));
            if (changed.size === 0) {
              expect(variant.durationUs).toBe(original.durationUs);
              expect(clipsOf(variant).map(({ clip }) => clip.id)).toEqual(
                clipsOf(original).map(({ clip }) => clip.id),
              );
            }
          };
          check();

          for (const item of steps) {
            const planned = commandFor(snapshot, "converted", originalId, item);
            if (planned === null) continue;
            try {
              snapshot = deepFreeze(reduceEditCommand(snapshot, planned.command));
            } catch (error) {
              // Edits the Timeline refuses (e.g. an overlapping move) change nothing.
              if (error instanceof InvalidEditCommandError) continue;
              throw error;
            }
            if (planned.timingOf !== null) changed.add(planned.timingOf);
            if (planned.command.type === "set_aspect_ratio") canvasChanged = true;
            check();
          }

          // Converting back makes a third version with the same timing as the second.
          const current = snapshot.variants["converted"]!;
          const back = reduceEditCommand(snapshot, {
            type: "create_variant",
            sourceVariantId: "converted",
            variantId: "back",
            aspectRatio: current.aspectRatio === "16:9" ? "9:16" : "16:9",
            name: "Back",
          });
          expect(back.variants["converted"]).toEqual(current);
          expect(back.variants[originalId]).toEqual(original);
          expect(clipsOf(back.variants["back"]!).map(({ clip }) => timing(clip))).toEqual(
            clipsOf(current).map(({ clip }) => timing(clip)),
          );
          expect(back.variants["back"]!.durationUs).toBe(current.durationUs);
          // The snapshot survives serialization unchanged, shared structure included.
          expect(JSON.parse(JSON.stringify(back))).toEqual(back);
        }),
        { numRuns: 250 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
