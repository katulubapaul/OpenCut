import type { TimelineVariantV1 } from "@opencut/contracts";

/*
 * YouTube, TikTok, and Instagram feed Safe Zones (Requirements 6.4, 6.5), as shares of the canvas.
 *
 * `safe` is where important content stays visible: away from the edges that some
 * screens cut off and from the platform's own controls. `overlays` are the parts the
 * platform covers, shown in the Preview so the Creator can see what viewers will lose.
 * Values follow the platforms' published layout guidance, rounded to simple margins.
 */

export interface ZoneRect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

export interface SafeZoneSpec {
  readonly preset: TimelineVariantV1["safeZonePreset"];
  readonly name: string;
  readonly safe: ZoneRect;
  readonly overlays: readonly (ZoneRect & { readonly label: string })[];
}

export const SAFE_ZONES: Readonly<Record<TimelineVariantV1["safeZonePreset"], SafeZoneSpec>> = {
  youtube: {
    preset: "youtube",
    name: "YouTube safe zone",
    safe: { left: 0.05, top: 0.05, right: 0.95, bottom: 0.86 },
    overlays: [
      { label: "Player controls and progress bar", left: 0, top: 0.88, right: 1, bottom: 1 },
    ],
  },
  tiktok: {
    preset: "tiktok",
    name: "TikTok safe zone",
    safe: { left: 0.06, top: 0.1, right: 0.84, bottom: 0.78 },
    overlays: [
      { label: "Top bar", left: 0, top: 0, right: 1, bottom: 0.08 },
      { label: "Like, comment, and share buttons", left: 0.86, top: 0.35, right: 1, bottom: 0.8 },
      { label: "Caption, name, and sound", left: 0, top: 0.8, right: 1, bottom: 1 },
    ],
  },
  instagram: {
    preset: "instagram",
    name: "Instagram feed safe zone",
    // Feed posts (1:1 and 4:5) are shown whole, with no controls over them; some screens
    // and the grid preview cut a little off the edges.
    safe: { left: 0.05, top: 0.05, right: 0.95, bottom: 0.95 },
    overlays: [],
  },
};

export function insideRect(point: { x: number; y: number }, rect: ZoneRect): boolean {
  return (
    point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom
  );
}
