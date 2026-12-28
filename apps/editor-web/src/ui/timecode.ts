/** Formats integer microseconds as `MM:SS.mmm`. */
export function formatTimecode(timeUs: number): string {
  const totalMs = Math.floor(Math.max(0, timeUs) / 1000);
  const minutes = Math.floor(totalMs / 60_000);
  const seconds = Math.floor((totalMs % 60_000) / 1000);
  const ms = totalMs % 1000;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

/** Formats integer microseconds for screen readers, e.g. "1 minute 4.250 seconds". */
export function spokenTime(timeUs: number): string {
  const totalMs = Math.floor(Math.max(0, timeUs) / 1000);
  const minutes = Math.floor(totalMs / 60_000);
  const seconds = ((totalMs % 60_000) / 1000).toFixed(3);
  const secondsText = `${seconds} seconds`;
  if (minutes === 0) return secondsText;
  return `${String(minutes)} ${minutes === 1 ? "minute" : "minutes"} ${secondsText}`;
}
