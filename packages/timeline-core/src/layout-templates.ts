import { CANVAS_SIZES } from "@opencut/contracts";
import type {
  ClipV1,
  EditCommandV1,
  ProjectSnapshotV1,
  TimelineVariantV1,
} from "@opencut/contracts";

/*
 * Horizontal and vertical Layout Templates (Requirement 6.2).
 *
 * A template arranges the Clips the Creator designates for each role. It computes one
 * transform per Clip and returns a single `apply_layout_template` command, so applying
 * a layout is one undoable edit that never changes timing.
 *
 * Transforms follow the compositor: a visual Clip is contained in the canvas after its
 * crop, then scaled by `scale`; `x` and `y` move its center by a share of the canvas
 * width and height. Captions keep their default bottom-center position and move by `y`.
 * Crops are worked out from the source picture size, so a 16:9 recording fills a 9:16
 * canvas by cropping its sides rather than by being stretched.
 */

type Transform = NonNullable<ClipV1["transform"]>;
type AspectRatio = TimelineVariantV1["aspectRatio"];

export type LayoutTemplateId =
  | "youtube_full"
  | "youtube_picture_in_picture"
  | "tiktok_fill"
  | "tiktok_split"
  | "square_fill"
  | "portrait_fill";

export type LayoutRole = "main" | "presenter" | "captions";

export interface LayoutTemplate {
  readonly id: LayoutTemplateId;
  readonly name: string;
  readonly description: string;
  readonly aspectRatio: AspectRatio;
  /** Roles the template places. `main` is always required. */
  readonly roles: readonly LayoutRole[];
}

export const LAYOUT_TEMPLATES: readonly LayoutTemplate[] = [
  {
    id: "youtube_full",
    name: "Full frame",
    description: "The main video fills the 16:9 frame; captions sit at the bottom.",
    aspectRatio: "16:9",
    roles: ["main", "captions"],
  },
  {
    id: "youtube_picture_in_picture",
    name: "Slides with presenter",
    description:
      "The main video (slides or screen) fills the frame; the presenter appears small in the bottom-right corner.",
    aspectRatio: "16:9",
    roles: ["main", "presenter", "captions"],
  },
  {
    id: "tiktok_fill",
    name: "Vertical fill",
    description:
      "The main video is cropped to fill the 9:16 frame; captions are raised above TikTok's bottom controls.",
    aspectRatio: "9:16",
    roles: ["main", "captions"],
  },
  {
    id: "tiktok_split",
    name: "Vertical split",
    description:
      "The main video (slides or screen) fills the top half, the presenter the bottom half; captions sit between them.",
    aspectRatio: "9:16",
    roles: ["main", "presenter", "captions"],
  },
  {
    id: "square_fill",
    name: "Square fill",
    description:
      "The main video is cropped to fill the 1:1 square; captions sit a little above the bottom.",
    aspectRatio: "1:1",
    roles: ["main", "captions"],
  },
  {
    id: "portrait_fill",
    name: "Portrait fill",
    description:
      "The main video is cropped to fill the 4:5 frame; captions sit a little above the bottom.",
    aspectRatio: "4:5",
    roles: ["main", "captions"],
  },
];

/** The Timeline canvas of each aspect ratio. */
export { CANVAS_SIZES };

export interface LayoutAssignment {
  readonly main: readonly string[];
  readonly presenter?: readonly string[];
  readonly captions?: readonly string[];
  /**
   * Horizontal center of the subject in each Clip's source picture, 0 (left) to 1
   * (right). Vertical crops keep that point in frame. Defaults to the middle.
   */
  readonly subjectX?: Readonly<Record<string, number>>;
}

export class LayoutTemplateError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "LayoutTemplateError";
  }
}

const IDENTITY: Transform = {
  x: 0,
  y: 0,
  scale: 1,
  rotationDeg: 0,
  cropTop: 0,
  cropRight: 0,
  cropBottom: 0,
  cropLeft: 0,
};

const round = (value: number) => Math.round(value * 1e6) / 1e6;

/** The source picture's width / height, from the asset probe; 16:9 when unknown. */
export function sourceAspect(snapshot: ProjectSnapshotV1, clip: ClipV1): number {
  const asset = clip.assetId === null ? undefined : snapshot.assets[clip.assetId];
  const stream = asset?.probe.streams.find(
    (item) => item.kind === "video" && item.width !== null && item.height !== null,
  );
  return stream?.width != null && stream.height != null && stream.height > 0
    ? stream.width / stream.height
    : 16 / 9;
}

/**
 * Crops the sides (or top and bottom) of a source so it has the target width / height,
 * keeping the window around `subjectX` and inside the picture.
 */
export function cropToAspect(source: number, target: number, subjectX = 0.5): Transform {
  if (Math.abs(source - target) < 1e-9) return { ...IDENTITY };
  if (source > target) {
    const keep = target / source;
    const left = Math.min(Math.max(subjectX - keep / 2, 0), 1 - keep);
    return { ...IDENTITY, cropLeft: round(left), cropRight: round(1 - keep - left) };
  }
  const keep = source / target;
  const top = (1 - keep) / 2;
  return { ...IDENTITY, cropTop: round(top), cropBottom: round(1 - keep - top) };
}

function findClip(
  variant: TimelineVariantV1,
  clipId: string,
): { clip: ClipV1; kind: string } | null {
  for (const track of variant.tracks) {
    const clip = track.clips.find((item) => item.id === clipId);
    if (clip !== undefined) return { clip, kind: track.kind };
  }
  return null;
}

/** Transforms for each designated Clip under one template. */
export function layoutTransforms(
  snapshot: ProjectSnapshotV1,
  variantId: string,
  templateId: LayoutTemplateId,
  assignment: LayoutAssignment,
): Record<string, Transform> {
  const template = LAYOUT_TEMPLATES.find((item) => item.id === templateId);
  const variant = snapshot.variants[variantId];
  if (template === undefined) throw new LayoutTemplateError("Unknown layout template.");
  if (variant === undefined) throw new LayoutTemplateError("Unknown variant.");
  if (variant.aspectRatio !== template.aspectRatio) {
    throw new LayoutTemplateError(
      `This layout is for ${template.aspectRatio} videos; this version is ${variant.aspectRatio}.`,
    );
  }
  if (assignment.main.length === 0) {
    throw new LayoutTemplateError("Choose the main video for this layout.");
  }
  const presenter = assignment.presenter ?? [];
  if (presenter.length > 0 && !template.roles.includes("presenter")) {
    throw new LayoutTemplateError("This layout has no presenter position.");
  }
  if (template.roles.includes("presenter") && presenter.length === 0) {
    throw new LayoutTemplateError("Choose the presenter video for this layout.");
  }
  const all = [...assignment.main, ...presenter, ...(assignment.captions ?? [])];
  if (new Set(all).size !== all.length) {
    throw new LayoutTemplateError("A clip can have only one place in the layout.");
  }

  const canvas = CANVAS_SIZES[template.aspectRatio];
  const canvasAspect = canvas.width / canvas.height;
  const transforms: Record<string, Transform> = {};
  const visual = (clipId: string, expected: "visual" | "caption") => {
    const found = findClip(variant, clipId);
    if (found === null) throw new LayoutTemplateError("A chosen clip is not in this version.");
    const isCaption = found.kind === "caption";
    if (found.kind === "audio" || (expected === "caption") !== isCaption) {
      throw new LayoutTemplateError(
        expected === "caption"
          ? "Only caption clips can be placed as captions."
          : "Only video, image, or graphic clips can be placed as video.",
      );
    }
    return found.clip;
  };
  const subject = (clipId: string) => {
    const value = assignment.subjectX?.[clipId];
    return value === undefined ? 0.5 : Math.min(Math.max(value, 0), 1);
  };

  for (const clipId of assignment.main) {
    const clip = visual(clipId, "visual");
    const aspect = sourceAspect(snapshot, clip);
    switch (templateId) {
      case "youtube_full":
      case "youtube_picture_in_picture":
        transforms[clipId] = { ...IDENTITY };
        break;
      case "tiktok_fill":
      case "square_fill":
      case "portrait_fill":
        transforms[clipId] = cropToAspect(aspect, canvasAspect, subject(clipId));
        break;
      case "tiktok_split":
        // Full width in the top half: contained at full width, centered at 25% height.
        transforms[clipId] = {
          ...cropToAspect(aspect, Math.max(aspect, canvas.width / (canvas.height / 2))),
          y: -0.25,
        };
        break;
    }
  }
  for (const clipId of presenter) {
    const clip = visual(clipId, "visual");
    const aspect = sourceAspect(snapshot, clip);
    if (templateId === "youtube_picture_in_picture") {
      // A quarter-width inset with a margin of 3% of the frame.
      const scale = 0.28;
      const crop = cropToAspect(aspect, 16 / 9, subject(clipId));
      const shownWidth = scale; // contained at full width before scaling
      const shownHeight = (scale * canvasAspect) / (16 / 9);
      transforms[clipId] = {
        ...crop,
        scale,
        x: round(0.5 - 0.03 - shownWidth / 2),
        y: round(0.5 - 0.05 - shownHeight / 2),
      };
    } else {
      // Bottom half: cropped to the half-frame shape, centered at 75% height.
      transforms[clipId] = {
        ...cropToAspect(aspect, canvas.width / (canvas.height / 2), subject(clipId)),
        y: 0.25,
      };
    }
  }
  for (const clipId of assignment.captions ?? []) {
    visual(clipId, "caption");
    const y =
      templateId === "tiktok_fill"
        ? -0.14 // above the caption, like, and share controls
        : templateId === "tiktok_split"
          ? -0.42 // at the seam between the two halves
          : templateId === "square_fill" || templateId === "portrait_fill"
            ? -0.04 // clear of the bottom edge, which feeds crop on some screens
            : 0;
    transforms[clipId] = { ...IDENTITY, y };
  }
  return transforms;
}

/** The one undoable command that applies a template to the designated Clips. */
export function buildLayoutCommand(
  snapshot: ProjectSnapshotV1,
  variantId: string,
  templateId: LayoutTemplateId,
  assignment: LayoutAssignment,
): Extract<EditCommandV1, { type: "apply_layout_template" }> {
  const transforms = layoutTransforms(snapshot, variantId, templateId, assignment);
  return {
    type: "apply_layout_template",
    variantId,
    templateId,
    clipIds: Object.keys(transforms),
    transforms,
  };
}

export function templatesFor(aspectRatio: AspectRatio): LayoutTemplate[] {
  return LAYOUT_TEMPLATES.filter((template) => template.aspectRatio === aspectRatio);
}
