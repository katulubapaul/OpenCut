/*
 * Choosing what to share for a screen recording. Electron has no screen picker of its
 * own on Windows and Linux, so the desktop app shows a short native dialog that lists the
 * screens, then the open windows, and shares the one the person picks.
 */

/** What the dialog needs of an Electron DesktopCapturerSource. */
export interface CaptureSource {
  readonly id: string;
  readonly name: string;
}

/** Most windows listed, so the dialog stays readable. */
export const MAX_WINDOWS = 8;

/** Window titles longer than this are shortened in the dialog. */
const MAX_TITLE = 60;

export interface CaptureChoices {
  /** Button labels, in order; the last one is Cancel. */
  readonly labels: readonly string[];
  /** The source behind each label; null for Cancel. */
  readonly sources: readonly (CaptureSource | null)[];
}

/**
 * The dialog's buttons: every screen ("Entire screen", or "Screen 1", "Screen 2", …), then
 * up to MAX_WINDOWS windows by title, leaving out OpenCut's own window, then Cancel.
 */
export function captureChoices(
  screens: readonly CaptureSource[],
  windows: readonly CaptureSource[],
  ownWindowTitle: string,
): CaptureChoices {
  const labels: string[] = [];
  const sources: (CaptureSource | null)[] = [];
  screens.forEach((screen, index) => {
    labels.push(screens.length === 1 ? "Entire screen" : `Screen ${String(index + 1)}`);
    sources.push(screen);
  });
  const others = windows
    .filter((window) => window.name.trim() !== "" && window.name !== ownWindowTitle)
    .slice(0, MAX_WINDOWS);
  for (const window of others) {
    const title = window.name.trim();
    labels.push(
      `Window: ${title.length > MAX_TITLE ? `${title.slice(0, MAX_TITLE - 1)}…` : title}`,
    );
    sources.push(window);
  }
  labels.push("Cancel");
  sources.push(null);
  return { labels, sources };
}
