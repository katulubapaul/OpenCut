import {
  ClipAnimationV1Schema,
  TextStyleV1Schema,
  type ClipAnimationV1,
  type ClipV1,
  type TextStyleV1,
  type TimelineVariantV1,
} from "@opencut/contracts";
import { BASE_TEXT_STYLE } from "@opencut/timeline-core";
import { z } from "zod";

/*
 * Helpers for the Text tab: which Clips are Text Overlays, colour values for colour
 * inputs, and custom Title Presets saved in this browser for every Project
 * (Requirement 8.4).
 */

export interface TextOverlayRef {
  readonly trackId: string;
  readonly clipId: string;
}

/** A text Clip's Text Style; plain text without one is edited from the base style. */
export function textStyleOf(clip: ClipV1): TextStyleV1 | null {
  const content = clip.generatedContent;
  if (content?.type !== "text") return null;
  return content.textStyle ?? BASE_TEXT_STYLE;
}

/** The Text Overlays of a version on graphics Tracks, in Timeline order. */
export function textOverlaysOf(
  variant: TimelineVariantV1,
): { readonly ref: TextOverlayRef; readonly clip: ClipV1; readonly text: string }[] {
  return variant.tracks
    .filter((track) => track.kind === "graphic")
    .flatMap((track) =>
      track.clips.flatMap((clip) =>
        clip.generatedContent?.type === "text"
          ? [
              {
                ref: { trackId: track.id, clipId: clip.id },
                clip,
                text: clip.generatedContent.text,
              },
            ]
          : [],
      ),
    )
    .sort(
      (a, b) =>
        a.clip.timelineStartUs - b.clip.timelineStartUs || a.clip.id.localeCompare(b.clip.id),
    );
}

const HEX = /^#([0-9a-f]{6})$/i;
const SHORT_HEX = /^#([0-9a-f]{3})$/i;
const RGBA = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*(?:,\s*([\d.]+)\s*)?\)$/i;

/** A CSS colour as #rrggbb and an alpha, for a colour input; unknown colours are white. */
export function splitColour(colour: string): { hex: string; alpha: number } {
  const hex = HEX.exec(colour);
  if (hex !== null) return { hex: colour.toLowerCase(), alpha: 1 };
  const short = SHORT_HEX.exec(colour);
  if (short !== null) {
    const [r, g, b] = [...(short[1] ?? "fff")].map((digit) => digit + digit);
    return { hex: `#${r ?? "ff"}${g ?? "ff"}${b ?? "ff"}`.toLowerCase(), alpha: 1 };
  }
  const rgba = RGBA.exec(colour);
  if (rgba !== null) {
    const part = (index: number) =>
      Math.min(255, Number(rgba[index])).toString(16).padStart(2, "0");
    const alpha = rgba[4] === undefined ? 1 : Math.min(1, Math.max(0, Number(rgba[4])));
    return { hex: `#${part(1)}${part(2)}${part(3)}`, alpha };
  }
  return { hex: "#ffffff", alpha: 1 };
}

/** A #rrggbb colour with an alpha, as the shortest CSS value. */
export function joinColour(hex: string, alpha: number): string {
  if (alpha >= 1) return hex.toLowerCase();
  const value = Number.parseInt(hex.slice(1), 16);
  const rounded = Math.round(Math.max(0, alpha) * 100) / 100;
  return `rgba(${String((value >> 16) & 255)}, ${String((value >> 8) & 255)}, ${String(value & 255)}, ${String(rounded)})`;
}

export interface CustomTitlePreset {
  readonly id: string;
  readonly name: string;
  readonly textStyle: TextStyleV1;
  readonly animation: ClipAnimationV1 | null;
}

const PRESETS_KEY = "opencut.customTitlePresets";
const PRESET_LIMIT = 50;

const CustomPresetSchema = z
  .object({
    id: z.string().min(1).max(64),
    name: z.string().trim().min(1).max(60),
    textStyle: TextStyleV1Schema,
    animation: ClipAnimationV1Schema.nullable(),
  })
  .strict();

type Storage2 = Pick<Storage, "getItem" | "setItem">;

/** The saved presets; entries that are not valid presets are skipped. */
export function customPresets(storage: Pick<Storage, "getItem"> | null): CustomTitlePreset[] {
  try {
    const parsed = JSON.parse(storage?.getItem(PRESETS_KEY) ?? "[]") as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((item) => {
      const result = CustomPresetSchema.safeParse(item);
      return result.success ? [result.data] : [];
    });
  } catch {
    return [];
  }
}

function store(storage: Storage2 | null, presets: CustomTitlePreset[]): CustomTitlePreset[] {
  try {
    storage?.setItem(PRESETS_KEY, JSON.stringify(presets));
  } catch {
    // Storage may be full or turned off; the presets then last for this session only.
  }
  return presets;
}

/** Saves a preset; one with the same name is replaced. Newest first. */
export function savePreset(
  storage: Storage2 | null,
  preset: CustomTitlePreset,
): CustomTitlePreset[] {
  const name = preset.name.trim();
  const others = customPresets(storage).filter(
    (item) => item.name.toLowerCase() !== name.toLowerCase(),
  );
  return store(storage, [{ ...preset, name }, ...others].slice(0, PRESET_LIMIT));
}

export function deletePreset(storage: Storage2 | null, id: string): CustomTitlePreset[] {
  return store(
    storage,
    customPresets(storage).filter((item) => item.id !== id),
  );
}

export function browserStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}
