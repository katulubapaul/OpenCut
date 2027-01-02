import { ClipV1Schema, EasingSchema, MAX_ZOOM_SCALE } from "@opencut/contracts";
import { z } from "zod";

import type { RenderGraph } from "./graph.js";

/*
 * Runtime schema of a render graph, for the process boundary: the Render Worker accepts a
 * graph only if it matches this shape, then runs validateRenderGraph on it as well.
 */

/** One row of a colour matrix: [r, g, b, offset]. */
const ColorRow = z.tuple([
  z.number().finite().min(-8).max(8),
  z.number().finite().min(-8).max(8),
  z.number().finite().min(-8).max(8),
  z.number().finite().min(-8).max(8),
]);

const Id = z.string().min(1).max(512);
const Us = z.number().int().nonnegative().safe();
const Finite = z.number().finite();
/** A green screen row (see chroma-key.ts): a narrow soft edge gives large numbers. */
const KeyRow = z.tuple([Finite, Finite, Finite, Finite]);

const Style = z
  .object({
    fontFamily: z.string().min(1).max(200),
    fontSizePx: z.number().positive().finite(),
    color: z.string().min(1).max(64),
    backgroundColor: z.string().min(1).max(64).nullable(),
    align: z.enum(["left", "center", "right"]),
  })
  .strict();

const Transform = z
  .object({
    x: Finite,
    y: Finite,
    scale: z.number().positive().finite(),
    rotationDeg: Finite,
    cropTop: z.number().min(0).max(1),
    cropRight: z.number().min(0).max(1),
    cropBottom: z.number().min(0).max(1),
    cropLeft: z.number().min(0).max(1),
  })
  .strict();

const Preset = z
  .object({
    id: z.enum(["youtube", "youtube_4k", "tiktok", "instagram_square", "instagram_portrait"]),
    name: z.string().min(1),
    aspectRatio: z.enum(["16:9", "9:16", "1:1", "4:5"]),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    fps: z.number().int().positive(),
    container: z.literal("mp4"),
    video: z
      .object({
        encoder: z.literal("libx264"),
        profile: z.literal("high"),
        pixelFormat: z.literal("yuv420p"),
        crf: z.number().int().min(0).max(51),
        speed: z.enum(["medium", "fast", "veryfast", "ultrafast"]),
        maxBitrateKbps: z.number().int().positive(),
      })
      .strict(),
    audio: z
      .object({
        encoder: z.literal("aac"),
        sampleRate: z.literal(48_000),
        channels: z.literal(2),
        bitrateKbps: z.number().int().positive(),
      })
      .strict(),
    summary: z.string().min(1),
  })
  .strict();

const Node = z.discriminatedUnion("type", [
  z
    .object({
      id: Id,
      type: z.literal("source"),
      clipId: Id,
      assetId: Id,
      uri: z.string().min(1).max(32_767).startsWith("file:"),
      mediaKind: z.enum(["video", "image", "audio"]),
      sourceWidth: z.number().int().positive().nullable(),
      sourceHeight: z.number().int().positive().nullable(),
      hasAudio: z.boolean(),
    })
    .strict(),
  z
    .object({
      id: Id,
      type: z.literal("drawn"),
      clipId: Id,
      kind: z.enum(["text", "image", "annotation"]),
      clip: ClipV1Schema,
      imageUri: z.string().min(1).max(32_767).startsWith("file:").nullable(),
      firstFrame: z.number().int().nonnegative().safe(),
      frameCount: z.number().int().positive().max(10_000_000),
    })
    .strict(),
  z
    .object({
      id: Id,
      type: z.literal("trim"),
      input: Id,
      sourceStartUs: Us,
      sourceDurationUs: Us.positive(),
      timelineStartUs: Us,
      timelineDurationUs: Us.positive(),
    })
    .strict(),
  z
    .object({
      id: Id,
      type: z.literal("place"),
      input: Id,
      crop: z
        .object({
          x: z.number().int().nonnegative(),
          y: z.number().int().nonnegative(),
          width: z.number().int().positive(),
          height: z.number().int().positive(),
        })
        .strict(),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      centerX: Finite,
      centerY: Finite,
      rotationDeg: Finite,
      opacity: z.number().min(0).max(1).optional(),
      color: z.tuple([ColorRow, ColorRow, ColorRow]).optional(),
      key: z
        .object({ alpha: KeyRow, spillWeight: KeyRow, spill: z.number().min(0).max(1) })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      id: Id,
      type: z.literal("canvas"),
      width: z.number().int().positive(),
      height: z.number().int().positive(),
      fps: z.number().int().positive(),
      durationUs: Us,
      color: z.literal("black"),
    })
    .strict(),
  z
    .object({ id: Id, type: z.literal("overlay"), base: Id, layer: Id, startUs: Us, endUs: Us })
    .strict(),
  z
    .object({
      id: Id,
      type: z.literal("transition"),
      base: Id,
      transitionId: Id,
      // Only catalogue names are accepted (checked by validateRenderGraph); the pattern
      // keeps anything else out of the filter graph.
      xfade: z.string().regex(/^[a-z]{1,32}$/),
      easing: EasingSchema,
      from: Id.nullable(),
      to: Id.nullable(),
      background: z.enum(["black", "transparent"]),
      startUs: Us,
      endUs: Us,
    })
    .strict(),
  z
    .object({
      id: Id,
      type: z.literal("text"),
      base: Id,
      items: z.array(
        z
          .object({
            clipId: Id,
            kind: z.enum(["caption", "text", "emphasis"]),
            text: z.string().max(10_000),
            style: Style,
            bold: z.boolean(),
            transform: Transform.nullable(),
            startUs: Us,
            endUs: Us,
          })
          .strict(),
      ),
    })
    .strict(),
  z
    .object({
      id: Id,
      type: z.literal("audio"),
      input: Id,
      gain: z.number().nonnegative().finite(),
      delayUs: Us,
      fades: z
        .array(
          z
            .object({
              type: z.enum(["in", "out"]),
              startUs: Us,
              durationUs: Us.positive(),
            })
            .strict(),
        )
        // A Transition's crossfade and the Clip's own fade, at each end.
        .max(4),
      ducking: z
        .object({
          level: z.number().min(0).max(1),
          fadeUs: Us.max(2_000_000),
          ranges: z
            .array(z.object({ startUs: Us, endUs: Us }).strict())
            .min(1)
            .max(2_000),
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      id: Id,
      type: z.literal("blur"),
      base: Id,
      shape: z.enum(["rectangle", "ellipse"]),
      x: z.number().int().nonnegative(),
      y: z.number().int().nonnegative(),
      width: z.number().int().min(2),
      height: z.number().int().min(2),
      padding: z
        .object({
          left: z.number().int().nonnegative(),
          top: z.number().int().nonnegative(),
          right: z.number().int().nonnegative(),
          bottom: z.number().int().nonnegative(),
        })
        .strict(),
      sigma: z.number().positive().max(400),
      startUs: Us,
      endUs: Us,
    })
    .strict(),
  z
    .object({
      id: Id,
      type: z.literal("zoom"),
      base: Id,
      centerX: z.number().min(0).max(1),
      centerY: z.number().min(0).max(1),
      scale: z.number().min(1).max(MAX_ZOOM_SCALE),
      rampUs: Us,
      // In a part of a long Timeline, the clip may start before the part (a negative time).
      clipStartUs: z.number().int().safe(),
      clipEndUs: z.number().int().safe(),
      startUs: Us,
      endUs: Us,
    })
    .strict(),
  z.object({ id: Id, type: z.literal("mix"), inputs: z.array(Id), durationUs: Us }).strict(),
  z
    .object({
      id: Id,
      type: z.literal("encode"),
      video: Id,
      audio: Id,
      preset: Preset,
      outputPath: z.string().min(1).max(32_767),
      still: z.object({ atUs: Us }).strict().optional(),
    })
    .strict(),
]);

export const RenderGraphSchema: z.ZodType<RenderGraph> = z
  .object({
    projectId: Id,
    revision: z.number().int().nonnegative().safe(),
    variantId: Id,
    durationUs: Us,
    preset: Preset,
    nodes: z.array(Node).max(20_000),
    outputNodeId: Id,
  })
  .strict() as unknown as z.ZodType<RenderGraph>;
