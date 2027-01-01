import type { ReactNode } from "react";

/*
 * Line icons for toolbar buttons, drawn on a 24-unit grid with the current text colour.
 * They are decorative: every icon button keeps its full command name as its accessible
 * name and tooltip.
 */

function Svg({ children }: { children: ReactNode }) {
  return (
    <svg
      className="icon"
      viewBox="0 0 24 24"
      width="16"
      height="16"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

const ICONS: Readonly<Record<string, ReactNode>> = {
  save: (
    <>
      <path d="M5 3h11l3 3v13a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2z" />
      <path d="M8 3v5h7V3" />
      <rect x="8" y="13" width="8" height="6" rx="1" />
    </>
  ),
  close: (
    <>
      <path d="M9 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h3" />
      <path d="M16 16l4-4-4-4" />
      <path d="M20 12H10" />
    </>
  ),
  undo: (
    <>
      <path d="M9 14L4 9l5-5" />
      <path d="M4 9h10a6 6 0 0 1 0 12h-2" />
    </>
  ),
  redo: (
    <>
      <path d="M15 14l5-5-5-5" />
      <path d="M20 9H10a6 6 0 0 0 0 12h2" />
    </>
  ),
  trash: (
    <>
      <path d="M4 7h16" />
      <path d="M10 11v6M14 11v6" />
      <path d="M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12" />
      <path d="M9 7V4h6v3" />
    </>
  ),
  split: (
    <>
      <circle cx="6" cy="6" r="3" />
      <circle cx="6" cy="18" r="3" />
      <path d="M20 4L8.1 15.9M14.5 14.5L20 20M8.1 8.1L12 12" />
    </>
  ),
  duplicate: (
    <>
      <rect x="9" y="9" width="12" height="12" rx="2" />
      <path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1" />
    </>
  ),
  trimStart: (
    <>
      <path d="M8 4v16" />
      <path d="M12 6h7a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-7" />
      <path d="M8 12h4" />
    </>
  ),
  trimEnd: (
    <>
      <path d="M16 4v16" />
      <path d="M12 6H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h7" />
      <path d="M12 12h4" />
    </>
  ),
  nudgeLeft: <path d="M15 6l-6 6 6 6" />,
  nudgeRight: <path d="M9 6l6 6-6 6" />,
  nudgeLeftLarge: <path d="M12 6l-6 6 6 6M19 6l-6 6 6 6" />,
  nudgeRightLarge: <path d="M12 6l6 6-6 6M5 6l6 6-6 6" />,
  trackUp: (
    <>
      <path d="M12 19V5" />
      <path d="M6 11l6-6 6 6" />
    </>
  ),
  trackDown: (
    <>
      <path d="M12 5v14" />
      <path d="M6 13l6 6 6-6" />
    </>
  ),
  goToStart: (
    <>
      <path d="M6 5v14" />
      <path d="M18 6l-8 6 8 6z" fill="currentColor" />
    </>
  ),
  goToEnd: (
    <>
      <path d="M18 5v14" />
      <path d="M6 6l8 6-8 6z" fill="currentColor" />
    </>
  ),
  play: <path d="M7 4.5l13 7.5-13 7.5z" fill="currentColor" />,
  pause: (
    <>
      <rect x="6" y="5" width="4" height="14" rx="1" fill="currentColor" />
      <rect x="14" y="5" width="4" height="14" rx="1" fill="currentColor" />
    </>
  ),
  stepBack: (
    <>
      <path d="M16 6l-7 6 7 6" />
      <path d="M7 6v12" />
    </>
  ),
  stepForward: (
    <>
      <path d="M8 6l7 6-7 6" />
      <path d="M17 6v12" />
    </>
  ),
  stepBackLarge: (
    <>
      <path d="M11 6l-7 6 7 6z" fill="currentColor" />
      <path d="M20 6l-7 6 7 6z" fill="currentColor" />
    </>
  ),
  stepForwardLarge: (
    <>
      <path d="M4 6l7 6-7 6z" fill="currentColor" />
      <path d="M13 6l7 6-7 6z" fill="currentColor" />
    </>
  ),
  zoomIn: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-4-4M8 11h6M11 8v6" />
    </>
  ),
  zoomOut: (
    <>
      <circle cx="11" cy="11" r="7" />
      <path d="M20 20l-4-4M8 11h6" />
    </>
  ),
  captions: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M10 10.5a2 2 0 1 0 0 3M17 10.5a2 2 0 1 0 0 3" />
    </>
  ),
  text: (
    <>
      <path d="M5 6V4h14v2M12 4v16M9 20h6" />
    </>
  ),
  transition: (
    <>
      <path d="M4 5h7v14H4z" />
      <path d="M13 5l7 0 0 14-7 0" strokeDasharray="2 2" />
      <path d="M9 12h6M13 10l2 2-2 2" />
    </>
  ),
  layers: (
    <>
      <path d="M12 3l9 5-9 5-9-5z" />
      <path d="M3 13l9 5 9-5" />
    </>
  ),
  sun: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
    </>
  ),
  moon: <path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z" />,
  expand: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M8 9l-2 3 2 3M16 9l2 3-2 3" />
    </>
  ),
  collapse: (
    <>
      <rect x="3" y="5" width="18" height="14" rx="2" />
      <path d="M8 5v14M16 5v14" />
    </>
  ),
  fullscreen: <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />,
  x: <path d="M6 6l12 12M18 6L6 18" />,
  folder: <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />,
  image: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <circle cx="9" cy="10" r="2" />
      <path d="M21 17l-5-5-9 8" />
    </>
  ),
  slides: (
    <>
      <rect x="3" y="4" width="18" height="12" rx="1.5" />
      <path d="M12 16v4M8 20h8M7 8h6M7 11h10" />
    </>
  ),
  browse: (
    <>
      <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
      <path d="M12 11v5M9.5 13.5h5" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  import: (
    <>
      <path d="M12 3v12" />
      <path d="M7 10l5 5 5-5" />
      <path d="M5 21h14" />
    </>
  ),
  film: (
    <>
      <rect x="3" y="4" width="18" height="16" rx="2" />
      <path d="M7 4v16M17 4v16M3 9h4M3 15h4M17 9h4M17 15h4" />
    </>
  ),
  audio: (
    <>
      <path d="M9 18V6l10-2v12" />
      <circle cx="6.5" cy="18" r="2.5" />
      <circle cx="16.5" cy="16" r="2.5" />
    </>
  ),
  marker: <path d="M6 3h12v11l-6 6-6-6z" />,
  markerNext: (
    <>
      <path d="M4 4h9v8l-4.5 4.5L4 12z" />
      <path d="M16 8l4 4-4 4" />
    </>
  ),
  markerPrevious: (
    <>
      <path d="M11 4h9v8l-4.5 4.5L11 12z" />
      <path d="M8 8l-4 4 4 4" />
    </>
  ),
  mute: (
    <>
      <path d="M4 9h4l5-4v14l-5-4H4z" />
      <path d="M17 9l4 6M21 9l-4 6" />
    </>
  ),
  snapping: (
    <>
      <path d="M6 4v8a6 6 0 0 0 12 0V4" />
      <path d="M6 8h4M14 8h4" />
    </>
  ),
};

/** Icons for registry commands, by command ID. */
const COMMAND_ICONS: Readonly<Record<string, string>> = {
  "project.save": "save",
  "project.close": "close",
  "history.undo": "undo",
  "history.redo": "redo",
  "timeline.addText": "text",
  "timeline.deleteSelection": "trash",
  "timeline.splitAtPlayhead": "split",
  "timeline.duplicateSelection": "duplicate",
  "timeline.trimStartToPlayhead": "trimStart",
  "timeline.trimEndToPlayhead": "trimEnd",
  "timeline.nudgeLeft": "nudgeLeft",
  "timeline.nudgeRight": "nudgeRight",
  "timeline.nudgeLeftLarge": "nudgeLeftLarge",
  "timeline.nudgeRightLarge": "nudgeRightLarge",
  "timeline.moveToTrackAbove": "trackUp",
  "timeline.moveToTrackBelow": "trackDown",
  "playback.goToStart": "goToStart",
  "playback.goToEnd": "goToEnd",
  "playback.togglePlay": "play",
  "playback.stepBack": "stepBack",
  "playback.stepForward": "stepForward",
  "playback.stepBackLarge": "stepBackLarge",
  "playback.stepForwardLarge": "stepForwardLarge",
  "view.zoomIn": "zoomIn",
  "view.zoomOut": "zoomOut",
  "view.toggleSnapping": "snapping",
  "markers.add": "marker",
  "markers.next": "markerNext",
  "markers.previous": "markerPrevious",
};

export function Icon({ name }: { name: string }) {
  const icon = ICONS[name];
  return icon === undefined ? null : <Svg>{icon}</Svg>;
}

/** The icon for a command, or null when it has none. `pressed` swaps play for pause. */
export function commandIcon(commandId: string, pressed: boolean | undefined): ReactNode {
  const name = COMMAND_ICONS[commandId];
  if (name === undefined) return null;
  return <Icon name={name === "play" && pressed === true ? "pause" : name} />;
}
