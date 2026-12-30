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
