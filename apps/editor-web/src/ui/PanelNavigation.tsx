import { toDisplayShortcut } from "../commands/shortcuts.js";
import { useEditor } from "./editor-context.js";
import { inspectorTabForHeading, useInspector } from "./Inspector.js";

/*
 * Keyboard access to every workflow (Requirements 10.4, 10.5): a "Go to" list moves focus
 * to any panel's heading, and a list of keyboard shortcuts names every command that has
 * one, with the keys for this platform.
 */

const PANELS: readonly { readonly id: string; readonly label: string }[] = [
  { id: "media-bin-heading", label: "Media bin" },
  { id: "preview-heading", label: "Preview" },
  { id: "timeline-heading", label: "Timeline" },
  { id: "transcript-heading", label: "Transcript" },
  { id: "caption-inspector-heading", label: "Captions" },
  { id: "text-heading", label: "Text" },
  { id: "transitions-heading", label: "Transitions" },
  { id: "layout-heading", label: "Versions and layout" },
  { id: "export-heading", label: "Export" },
  { id: "plan-heading", label: "AI edit plan" },
  { id: "mcp-heading", label: "MCP tools" },
];

export function focusHeading(id: string): boolean {
  const heading = document.getElementById(id);
  if (heading === null) return false;
  if (!heading.hasAttribute("tabindex")) heading.setAttribute("tabindex", "-1");
  heading.focus();
  heading.scrollIntoView?.({ block: "start" });
  return true;
}

/**
 * Skip links to every panel. They stay out of sight until one of them has keyboard focus,
 * so they do not crowd the workspace. A panel inside the inspector is shown first.
 */
export function PanelNavigation() {
  const inspector = useInspector();
  function goTo(headingId: string): void {
    const tab = inspectorTabForHeading(headingId);
    if (tab !== null) inspector?.show(tab);
    // The media bin is hidden in focus mode; show the side panels to reach it.
    else if (headingId === "media-bin-heading") inspector?.setFocusPreview(false);
    focusHeading(headingId);
  }
  return (
    <nav aria-label="Go to panel" className="panel-navigation">
      <ul>
        {PANELS.map((panel) => (
          <li key={panel.id}>
            <button type="button" onClick={() => goTo(panel.id)}>
              {panel.label}
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function KeyboardHelp() {
  const { registry, isApple } = useEditor();
  const commands = registry.list().filter((command) => command.shortcuts.length > 0);
  return (
    <details className="keyboard-help">
      <summary>Keyboard shortcuts</summary>
      {/* Focusable so the list can be scrolled with the keyboard when it is taller than the window. */}
      <div
        className="keyboard-help-popover"
        tabIndex={0}
        role="region"
        aria-label="Keyboard shortcuts"
      >
        <dl data-testid="keyboard-shortcuts">
          {commands.map((command) => (
            <div key={command.id}>
              <dt>{command.label}</dt>
              <dd>
                {command.shortcuts
                  .map((shortcut) => toDisplayShortcut(shortcut, isApple))
                  .join(" or ")}
              </dd>
            </div>
          ))}
        </dl>
        <p className="hint">
          Shortcuts work when focus is not in a text field. Every action also has a button, and Tab
          moves between them.
        </p>
      </div>
    </details>
  );
}
