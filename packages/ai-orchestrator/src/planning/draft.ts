import {
  PlanSuggestionV1Schema,
  type ClipV1,
  type EditCommandV1,
  type OmittedPlanItemV1,
  type PlanSuggestionV1,
  type ProjectSnapshotV1,
  type TimeRange,
  type TrackV1,
} from "@opencut/contracts";
import { validateEditCommand } from "@opencut/timeline-core";
import { z } from "zod";

import type { BuiltContext } from "./context.js";
import { AI_ITEM_ERROR_CODES, AI_PLAN_ERROR_CODES, AiPlanningError } from "./provider.js";

/*
 * Edit Plan drafts (Requirements 4.1, 4.2, 4.7).
 *
 * A provider answers with a draft in this strict shape. Every item names one supported
 * operation, in Timeline microseconds and context aliases, with a summary and a reason.
 * The compiler turns each valid item into exactly one Edit Command for the current
 * Project and checks it with the same validator the command pipeline uses. Items that
 * fail any check are left out with a plain-language reason. Drafts never change the
 * Project.
 */

export const MAX_PLAN_ITEMS = 50;

const timeUs = z.number().int().nonnegative().safe();
const text = (max: number) => z.string().trim().min(1).max(max);
const explained = { summary: text(200), reason: text(500) };

const styleSchema = z
  .object({
    fontFamily: z.enum(["sans-serif", "serif", "monospace"]).optional(),
    fontSizePx: z.number().int().min(8).max(200).optional(),
    color: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .optional(),
    backgroundColor: z
      .string()
      .regex(/^#[0-9a-fA-F]{6}$/)
      .nullable()
      .optional(),
    align: z.enum(["left", "center", "right"]).optional(),
  })
  .strict();

export const DraftItemSchema = z.discriminatedUnion("op", [
  z
    .object({ op: z.literal("remove_range"), startUs: timeUs, endUs: timeUs, ...explained })
    .strict(),
  z
    .object({ op: z.literal("add_chapter_marker"), atUs: timeUs, title: text(120), ...explained })
    .strict(),
  z
    .object({
      op: z.literal("add_title_card"),
      startUs: timeUs,
      endUs: timeUs,
      text: text(200),
      ...explained,
    })
    .strict(),
  z
    .object({
      op: z.literal("add_emphasis"),
      startUs: timeUs,
      endUs: timeUs,
      label: text(80),
      ...explained,
    })
    .strict(),
  z
    .object({
      op: z.literal("update_caption"),
      clip: text(64),
      text: z.string().max(500),
      ...explained,
    })
    .strict(),
  z
    .object({
      op: z.literal("style_captions"),
      track: text(64).optional(),
      style: styleSchema,
      ...explained,
    })
    .strict(),
]);

export const PlanDraftSchema = z
  .object({
    /** Set when the request cannot be done with these operations: an explanation. */
    unsupported: z.string().trim().min(1).max(500).nullable().optional(),
    items: z.array(z.unknown()).max(500),
    suggestions: z.array(z.unknown()).max(100).optional(),
  })
  .strict();

export type DraftItem = z.infer<typeof DraftItemSchema>;

/** Operations offered to providers, with the description they see. */
export const DRAFT_OPERATIONS: Readonly<Record<DraftItem["op"], string>> = {
  remove_range:
    "Remove [startUs, endUs) of the Timeline and close the gap (silence, filler words, retakes).",
  add_chapter_marker: "Add a chapter marker titled `title` at `atUs`.",
  add_title_card: "Show `text` as a title card from startUs to endUs.",
  add_emphasis: "Show an emphasis label from startUs to endUs.",
  update_caption: "Replace the text of the caption clip `clip`.",
  style_captions: "Change the style of every caption on caption track `track` (or the first).",
};

/** A chapter marker is a point; it is stored as a 1-second Clip from that point. */
const CHAPTER_MARKER_US = 1_000_000;

export interface CompiledItem {
  readonly summary: string;
  readonly reason: string;
  readonly affectedRange: TimeRange | null;
  readonly command: EditCommandV1;
  /** The validated draft item, in real IDs, kept to re-check the item later. */
  readonly operation: DraftItem;
}

export interface CompiledDraft {
  readonly suggestions: readonly PlanSuggestionV1[];
  readonly items: readonly CompiledItem[];
  readonly omitted: readonly OmittedPlanItemV1[];
}

class ItemRejected extends Error {
  public constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function inSelection(range: TimeRange, selection: readonly TimeRange[]): boolean {
  return selection.some(
    (selected) => range.startUs >= selected.startUs && range.endUs <= selected.endUs,
  );
}

function firstTrack(snapshot: ProjectSnapshotV1, kind: TrackV1["kind"]): TrackV1 | undefined {
  const variant = snapshot.variants[snapshot.activeVariantId];
  return [...(variant?.tracks ?? [])]
    .filter((track) => track.kind === kind)
    .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))[0];
}

function generatedClip(
  id: string,
  range: TimeRange,
  content: NonNullable<ClipV1["generatedContent"]>,
): ClipV1 {
  const durationUs = range.endUs - range.startUs;
  return {
    id,
    assetId: null,
    timelineStartUs: range.startUs,
    timelineDurationUs: durationUs,
    sourceStartUs: 0,
    sourceDurationUs: durationUs,
    transform: null,
    gain: null,
    generatedContent: content,
  };
}

const TITLE_STYLE = {
  fontFamily: "sans-serif",
  fontSizePx: 72,
  color: "#ffffff",
  backgroundColor: "#1a73e8",
  align: "center" as const,
};

export interface CompileOptions {
  readonly snapshot: ProjectSnapshotV1;
  readonly context: BuiltContext;
  readonly createClipId: () => string;
}

/** Compiles one draft item. Throws ItemRejected with a plain reason. */
function compileItem(item: DraftItem, options: CompileOptions): CompiledItem {
  const { snapshot, context, createClipId } = options;
  const variant = snapshot.variants[snapshot.activeVariantId];
  if (variant === undefined)
    throw new ItemRejected(AI_ITEM_ERROR_CODES.rejectedByTimeline, "The project has no timeline.");
  const selection = context.context.selection;
  const range = (startUs: number, endUs: number): TimeRange => {
    if (endUs <= startUs)
      throw new ItemRejected(AI_ITEM_ERROR_CODES.outOfRange, "The proposed time range is empty.");
    if (endUs > variant.durationUs)
      throw new ItemRejected(
        AI_ITEM_ERROR_CODES.outOfRange,
        "The proposed time range is past the end of the timeline.",
      );
    const result = { startUs, endUs };
    if (!inSelection(result, selection)) {
      throw new ItemRejected(
        AI_ITEM_ERROR_CODES.outsideSelection,
        "The proposed change is outside the part of the timeline you selected.",
      );
    }
    return result;
  };
  const graphicTrack = () => {
    const track = firstTrack(snapshot, "graphic");
    if (track === undefined)
      throw new ItemRejected(
        AI_ITEM_ERROR_CODES.noTarget,
        "The timeline has no graphics track for this.",
      );
    return track;
  };
  const base = { summary: item.summary, reason: item.reason };

  switch (item.op) {
    case "remove_range": {
      const affected = range(item.startUs, item.endUs);
      return {
        ...base,
        affectedRange: affected,
        operation: item,
        command: { type: "remove_timeline_range", variantId: variant.id, range: affected },
      };
    }
    case "add_chapter_marker": {
      const affected = range(
        item.atUs,
        Math.min(variant.durationUs, item.atUs + CHAPTER_MARKER_US),
      );
      return {
        ...base,
        affectedRange: affected,
        operation: item,
        command: {
          type: "add_clip",
          variantId: variant.id,
          trackId: graphicTrack().id,
          clip: generatedClip(createClipId(), affected, {
            type: "chapter_marker",
            title: item.title,
          }),
        },
      };
    }
    case "add_title_card":
    case "add_emphasis": {
      const affected = range(item.startUs, item.endUs);
      const content =
        item.op === "add_title_card"
          ? ({ type: "text", text: item.text, style: TITLE_STYLE } as const)
          : ({ type: "emphasis", label: item.label } as const);
      return {
        ...base,
        affectedRange: affected,
        operation: item,
        command: {
          type: "add_clip",
          variantId: variant.id,
          trackId: graphicTrack().id,
          clip: generatedClip(createClipId(), affected, content),
        },
      };
    }
    case "update_caption": {
      const clipId = context.aliases.clips.get(item.clip);
      const track = variant.tracks.find((candidate) =>
        candidate.clips.some((clip) => clip.id === clipId),
      );
      const clip = track?.clips.find((candidate) => candidate.id === clipId);
      if (track === undefined || clip === undefined || clip.generatedContent?.type !== "caption") {
        throw new ItemRejected(
          AI_ITEM_ERROR_CODES.unknownReference,
          "The caption it refers to does not exist.",
        );
      }
      const affected = range(clip.timelineStartUs, clip.timelineStartUs + clip.timelineDurationUs);
      return {
        ...base,
        affectedRange: affected,
        operation: { ...item, clip: clip.id },
        command: {
          type: "update_caption",
          variantId: variant.id,
          trackId: track.id,
          clipId: clip.id,
          text: item.text,
          range: affected,
          style: clip.generatedContent.style,
        },
      };
    }
    case "style_captions": {
      const trackId =
        item.track === undefined
          ? firstTrack(snapshot, "caption")?.id
          : context.aliases.tracks.get(item.track);
      const track = variant.tracks.find((candidate) => candidate.id === trackId);
      if (track === undefined || track.kind !== "caption") {
        throw new ItemRejected(
          AI_ITEM_ERROR_CODES.unknownReference,
          "The caption track it refers to does not exist.",
        );
      }
      if (track.clips.length === 0)
        throw new ItemRejected(AI_ITEM_ERROR_CODES.noTarget, "There are no captions to style.");
      // Only the style fields the draft sets replace the current ones.
      const overrides = Object.fromEntries(
        Object.entries(item.style).filter(([, value]) => value !== undefined),
      );
      const clips: ClipV1[] = track.clips.map((clip) =>
        clip.generatedContent?.type === "caption"
          ? {
              ...clip,
              generatedContent: {
                ...clip.generatedContent,
                style: { ...clip.generatedContent.style, ...overrides },
              },
            }
          : clip,
      );
      const start = Math.min(...clips.map((clip) => clip.timelineStartUs));
      const end = Math.max(...clips.map((clip) => clip.timelineStartUs + clip.timelineDurationUs));
      return {
        ...base,
        // Styling touches every caption on the Track, which may extend past a selection.
        affectedRange: { startUs: start, endUs: end },
        operation: { ...item, track: track.id },
        command: { type: "set_caption_clips", variantId: variant.id, trackId: track.id, clips },
      };
    }
  }
}

/**
 * Parses and compiles an untrusted draft. Throws AiPlanningError when the draft is not
 * a plan at all, or when the provider said the request is unsupported.
 */
export function compileDraft(raw: unknown, options: CompileOptions): CompiledDraft {
  const parsed = PlanDraftSchema.safeParse(raw);
  if (!parsed.success) {
    throw new AiPlanningError(
      AI_PLAN_ERROR_CODES.invalidOutput,
      "The AI service returned an answer OpenCut could not read, so no plan was made.",
    );
  }
  const { unsupported, items: rawItems } = parsed.data;
  if (typeof unsupported === "string" && rawItems.length === 0) {
    throw new AiPlanningError(
      AI_PLAN_ERROR_CODES.unsupported,
      `This request cannot be done with the editing operations OpenCut supports (removing parts, chapter markers, title cards, emphasis, and caption text and style). The AI service said: ${unsupported.replace(/\s+/g, " ")}`,
    );
  }
  const items: CompiledItem[] = [];
  const omitted: OmittedPlanItemV1[] = [];
  rawItems.forEach((rawItem, index) => {
    if (items.length >= MAX_PLAN_ITEMS) {
      omitted.push({
        index,
        code: AI_ITEM_ERROR_CODES.tooMany,
        message: `Only the first ${String(MAX_PLAN_ITEMS)} proposed changes are shown.`,
      });
      return;
    }
    const item = DraftItemSchema.safeParse(rawItem);
    if (!item.success) {
      omitted.push({
        index,
        code: AI_ITEM_ERROR_CODES.invalidShape,
        message: "This proposed change is not one OpenCut supports, or it has no reason.",
      });
      return;
    }
    try {
      const compiled = compileItem(item.data, options);
      const validation = validateEditCommand(options.snapshot, compiled.command);
      if (!validation.valid) {
        throw new ItemRejected(
          AI_ITEM_ERROR_CODES.rejectedByTimeline,
          "This change cannot be applied to the timeline as it is.",
        );
      }
      items.push(compiled);
    } catch (error) {
      if (!(error instanceof ItemRejected)) throw error;
      omitted.push({ index, code: error.code, message: error.message });
    }
  });
  // Suggestions change nothing; unusable ones are dropped, usable ones kept inside the Timeline.
  const durationUs = options.snapshot.variants[options.snapshot.activeVariantId]?.durationUs ?? 0;
  const suggestions = (parsed.data.suggestions ?? []).flatMap((raw) => {
    const suggestion = PlanSuggestionV1Schema.safeParse(raw);
    return suggestion.success &&
      suggestion.data.range.endUs <= durationUs &&
      inSelection(suggestion.data.range, options.context.context.selection)
      ? [suggestion.data]
      : [];
  });
  if (items.length === 0 && suggestions.length > 0) return { items, omitted, suggestions };
  if (items.length === 0) {
    throw new AiPlanningError(
      omitted.length === 0 ? AI_PLAN_ERROR_CODES.empty : AI_PLAN_ERROR_CODES.invalidOutput,
      omitted.length === 0
        ? "The AI service did not propose any changes for this request."
        : "None of the proposed changes could be used, so no plan was made.",
    );
  }
  return { items, omitted, suggestions };
}
