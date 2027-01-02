import {
  CANVAS_SIZES,
  type BrandKitV1,
  type ClipV1,
  type EditCommandV1,
  type ProjectSnapshotV1,
  type SourceAssetV1,
  type TextStyleV1,
} from "@opencut/contracts";

import { activeVariantOf, assetClipDurationUs } from "../timeline/timeline-edits.js";
import { orderedTracks } from "../timeline/timeline-geometry.js";

/*
 * Applying a brand kit to the active version of a Project, as Timeline edits:
 *
 * - intro: room made at the start (everything moves later), and the intro put
 *   there on the bottom video Track;
 * - outro: after the end of the lesson, on the bottom video Track;
 * - logo: on a new graphics Track above everything, in its corner, for the lesson itself
 *   (not over the intro or outro);
 * - text: every text overlay in the brand fonts (titles, 64 px and larger, in the heading
 *   font) and text colour, and text boxes in the accent colour.
 *
 * Files must already be imported; their Source Assets are passed in.
 */

export interface BrandParts {
  readonly logo: boolean;
  readonly text: boolean;
  readonly intro: boolean;
  readonly outro: boolean;
}

export interface BrandAssets {
  readonly logo?: SourceAssetV1 | undefined;
  readonly intro?: SourceAssetV1 | undefined;
  readonly outro?: SourceAssetV1 | undefined;
}

/** Text this large or larger is a title, and uses the heading font. */
export const HEADING_MIN_SIZE_PX = 64;
/** Space between the logo and the picture's edges, as a fraction of its width. */
export const LOGO_MARGIN = 0.03;

function pictureSize(asset: SourceAssetV1): { width: number; height: number } | null {
  const stream = asset.probe.streams.find(
    (item) => item.kind === "video" && item.width !== null && item.height !== null,
  );
  return stream?.width == null || stream.height == null
    ? null
    : { width: stream.width, height: stream.height };
}

/** Where the logo goes: its transform on a canvas, from its corner and size. */
export function logoTransform(
  logo: NonNullable<BrandKitV1["logo"]>,
  picture: { width: number; height: number },
  canvas: { width: number; height: number },
): NonNullable<ClipV1["transform"]> {
  const fit = Math.min(canvas.width / picture.width, canvas.height / picture.height);
  const width = (logo.sizePercent / 100) * canvas.width;
  const height = (picture.height / picture.width) * width;
  const margin = LOGO_MARGIN * canvas.width;
  const right = logo.corner.endsWith("right") ? 1 : -1;
  const down = logo.corner.startsWith("bottom") ? 1 : -1;
  const round = (value: number) => Math.round(value * 10_000) / 10_000;
  return {
    x: round((right * (canvas.width / 2 - margin - width / 2)) / canvas.width),
    y: round((down * (canvas.height / 2 - margin - height / 2)) / canvas.height),
    scale: round(width / (picture.width * fit)),
    rotationDeg: 0,
    cropTop: 0,
    cropRight: 0,
    cropBottom: 0,
    cropLeft: 0,
  };
}

/** A text style in the brand's fonts and colours. */
export function brandTextStyle(style: TextStyleV1, kit: BrandKitV1): TextStyleV1 {
  return {
    ...style,
    fontId: style.fontSizePx >= HEADING_MIN_SIZE_PX ? kit.headingFontId : kit.bodyFontId,
    color: kit.colors.text,
    box: style.box === null ? null : { ...style.box, color: kit.colors.accent },
  };
}

export function buildBrandCommands(
  snapshot: ProjectSnapshotV1,
  kit: BrandKitV1,
  parts: BrandParts,
  assets: BrandAssets,
  newId: () => string,
): { commands: EditCommandV1[]; done: string[]; problems: string[] } {
  const variant = activeVariantOf(snapshot);
  const commands: EditCommandV1[] = [];
  const done: string[] = [];
  const problems: string[] = [];
  if (variant === undefined) return { commands, done, problems: ["The project has no timeline."] };
  const tracks = orderedTracks(variant);
  const bottomVideo = tracks.find((track) => track.kind === "video");
  let topOrder = variant.tracks.reduce((highest, track) => Math.max(highest, track.order), -1);
  let lessonStartUs = 0;
  let lessonEndUs = variant.durationUs;

  const clipFor = (asset: SourceAssetV1, atUs: number): ClipV1 | null => {
    const durationUs = assetClipDurationUs(asset);
    if (durationUs === null) return null;
    return {
      id: newId(),
      assetId: asset.id,
      timelineStartUs: atUs,
      timelineDurationUs: durationUs,
      sourceStartUs: 0,
      sourceDurationUs: durationUs,
      transform: null,
      gain: asset.kind === "image" ? null : 1,
      generatedContent: null,
    };
  };
  const playable = (asset: SourceAssetV1 | undefined, what: string): asset is SourceAssetV1 => {
    if (asset === undefined) {
      problems.push(`The ${what} file could not be imported.`);
      return false;
    }
    if (asset.kind !== "video" && asset.kind !== "image") {
      problems.push(`The ${what} must be a video or a picture.`);
      return false;
    }
    return true;
  };

  if (parts.intro && kit.introUri !== null && playable(assets.intro, "intro")) {
    const clip = clipFor(assets.intro, 0);
    if (clip === null || bottomVideo === undefined) {
      problems.push("The intro could not be placed at the start.");
    } else {
      commands.push(
        {
          type: "insert_timeline_gap",
          variantId: variant.id,
          atUs: 0,
          durationUs: clip.timelineDurationUs,
        },
        { type: "add_clip", variantId: variant.id, trackId: bottomVideo.id, clip },
      );
      lessonStartUs = clip.timelineDurationUs;
      // Everything moved; the lesson now ends later.
      lessonEndUs += clip.timelineDurationUs;
      done.push("intro");
    }
  }

  if (parts.outro && kit.outroUri !== null && playable(assets.outro, "outro")) {
    const clip = clipFor(assets.outro, lessonEndUs);
    if (clip === null || bottomVideo === undefined) {
      problems.push("The outro could not be placed at the end.");
    } else {
      commands.push({ type: "add_clip", variantId: variant.id, trackId: bottomVideo.id, clip });
      done.push("outro");
    }
  }

  if (parts.logo && kit.logo !== null && playable(assets.logo, "logo")) {
    const size = pictureSize(assets.logo);
    if (size === null || lessonEndUs <= lessonStartUs) {
      problems.push(
        "The logo could not be placed: the lesson is empty, or the file has no picture.",
      );
    } else {
      const trackId = newId();
      topOrder += 1;
      const durationUs = lessonEndUs - lessonStartUs;
      commands.push(
        {
          type: "add_track",
          variantId: variant.id,
          track: { id: trackId, kind: "graphic", order: topOrder, rippleEnabled: true },
        },
        {
          type: "add_clip",
          variantId: variant.id,
          trackId,
          clip: {
            id: newId(),
            assetId: assets.logo.id,
            timelineStartUs: lessonStartUs,
            timelineDurationUs: durationUs,
            sourceStartUs: 0,
            sourceDurationUs: durationUs,
            transform: logoTransform(kit.logo, size, CANVAS_SIZES[variant.aspectRatio]),
            gain: null,
            generatedContent: null,
            opacity: kit.logo.opacity,
          },
        },
      );
      done.push("logo");
    }
  }

  if (parts.text) {
    // One edit per distinct resulting style, so clips that looked alike stay alike.
    const groups = new Map<
      string,
      { style: TextStyleV1; targets: { trackId: string; clipId: string }[] }
    >();
    for (const track of variant.tracks) {
      for (const clip of track.clips) {
        const content = clip.generatedContent;
        if (content?.type !== "text" || content.textStyle === undefined) continue;
        const style = brandTextStyle(content.textStyle, kit);
        const key = JSON.stringify(style);
        const group = groups.get(key) ?? { style, targets: [] };
        group.targets.push({ trackId: track.id, clipId: clip.id });
        groups.set(key, group);
      }
    }
    for (const group of groups.values()) {
      for (let start = 0; start < group.targets.length; start += 500) {
        commands.push({
          type: "style_text_overlays",
          variantId: variant.id,
          targets: group.targets.slice(start, start + 500),
          textStyle: group.style,
        });
      }
    }
    const count = [...groups.values()].reduce((sum, group) => sum + group.targets.length, 0);
    if (count > 0) done.push(`${String(count)} text${count === 1 ? "" : "s"}`);
  }
  return { commands, done, problems };
}
