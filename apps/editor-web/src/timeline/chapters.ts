import type { MarkerV1 } from "@opencut/contracts";

/*
 * YouTube chapters from Markers: one line per Marker, "0:00 Introduction", for a video
 * description. YouTube shows chapters only when the first starts at 0:00, there are at
 * least three, and each lasts at least 10 seconds; the problems say which rule is not met.
 */

const MIN_CHAPTERS = 3;
const MIN_CHAPTER_US = 10_000_000;

/** "0:05", "12:30", "1:02:03": whole seconds, as YouTube writes them. */
export function chapterTime(atUs: number): string {
  const total = Math.floor(atUs / 1_000_000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0
    ? `${String(hours)}:${String(minutes).padStart(2, "0")}:${seconds}`
    : `${String(minutes)}:${seconds}`;
}

export interface YouTubeChapters {
  readonly text: string;
  /** Plain-language reasons YouTube would not show these chapters; empty when it would. */
  readonly problems: readonly string[];
}

/** `markers` in time order; `durationUs` is the video's length, for the last chapter. */
export function youtubeChapters(markers: readonly MarkerV1[], durationUs: number): YouTubeChapters {
  const lines = markers.map(
    (marker, index) =>
      `${chapterTime(marker.atUs)} ${marker.label.trim() === "" ? `Chapter ${String(index + 1)}` : marker.label.trim()}`,
  );
  const problems: string[] = [];
  const first = markers[0];
  if (first === undefined || Math.floor(first.atUs / 1_000_000) !== 0) {
    problems.push("YouTube needs the first chapter at 0:00. Add a marker at the start.");
  }
  if (markers.length < MIN_CHAPTERS) {
    problems.push(`YouTube needs at least ${String(MIN_CHAPTERS)} chapters.`);
  }
  const short = markers.filter((marker, index) => {
    const endUs = markers[index + 1]?.atUs ?? durationUs;
    return endUs - marker.atUs < MIN_CHAPTER_US;
  });
  if (short.length > 0) {
    problems.push(
      `Each chapter must last at least 10 seconds. Too short: ${short.map((marker) => chapterTime(marker.atUs)).join(", ")}.`,
    );
  }
  return { text: lines.join("\n"), problems };
}

/** The longest short YouTube Shorts and Instagram Reels take. */
export const MAX_SHORT_US = 3 * 60 * 1_000_000;

export interface Chapter {
  readonly index: number;
  readonly title: string;
  readonly startUs: number;
  readonly endUs: number;
}

/** A short must last at least this long (two markers closer than this are one chapter). */
export const MIN_SHORT_US = 1_000_000;

/**
 * The chapters of a version from its Markers (in time order): each runs from its Marker to
 * the next, the last to the end. Markers at or after the end make no chapter, and a Marker
 * less than a second before the next one starts no chapter of its own.
 */
export function chaptersOf(markers: readonly MarkerV1[], durationUs: number): Chapter[] {
  const inside = markers.filter((marker) => marker.atUs < durationUs);
  const starts = inside.filter(
    (marker, index) => (inside[index + 1]?.atUs ?? durationUs) - marker.atUs >= MIN_SHORT_US,
  );
  return starts.map((marker, index) => ({
    index,
    title: marker.label.trim() === "" ? `Chapter ${String(index + 1)}` : marker.label.trim(),
    startUs: marker.atUs,
    endUs: starts[index + 1]?.atUs ?? durationUs,
  }));
}

/**
 * The file name of a chapter's short: "Fractions - 02 Halves", without characters file
 * names cannot have, at most 120 characters, and not starting with a dot.
 */
export function shortFileName(project: string, chapter: Chapter): string {
  const clean = (text: string) =>
    text
      .replace(/[/\\\0:*?"<>|]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  const number = String(chapter.index + 1).padStart(2, "0");
  const name = `${clean(project)} - ${number} ${clean(chapter.title)}`.slice(0, 116).trim();
  return name.replace(/^\.+/, "").trim() || `Short ${number}`;
}
