import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";

import { useEditorState } from "./editor-context.js";

/*
 * The inspector on the right of the workspace shows one tool at a time, as tabs
 * (WAI-ARIA tabs pattern: arrow keys, Home and End move between tabs). Inactive panels
 * stay mounted, so a half-filled form keeps its contents when the Creator switches tabs.
 */

export type InspectorTabId =
  | "record"
  | "transcript"
  | "caption"
  | "text"
  | "annotate"
  | "audio"
  | "clip"
  | "markers"
  | "blur"
  | "zoom"
  | "transitions"
  | "layout"
  | "brand"
  | "export"
  | "plan"
  | "mcp";

export interface InspectorTab {
  readonly id: InspectorTabId;
  readonly label: string;
  /** The id of the panel heading inside the tab, used by "Go to panel". */
  readonly headingId: string;
}

export const INSPECTOR_TABS: readonly InspectorTab[] = [
  { id: "transcript", label: "Transcript", headingId: "transcript-heading" },
  { id: "record", label: "Record", headingId: "record-heading" },
  { id: "caption", label: "Captions", headingId: "caption-inspector-heading" },
  { id: "text", label: "Text", headingId: "text-heading" },
  { id: "annotate", label: "Annotate", headingId: "annotate-heading" },
  { id: "audio", label: "Audio", headingId: "audio-heading" },
  { id: "clip", label: "Clip", headingId: "clip-heading" },
  { id: "markers", label: "Markers", headingId: "markers-heading" },
  { id: "blur", label: "Blur", headingId: "blur-heading" },
  { id: "zoom", label: "Zoom", headingId: "zoom-heading" },
  { id: "transitions", label: "Transitions", headingId: "transitions-heading" },
  { id: "layout", label: "Layout", headingId: "layout-heading" },
  { id: "brand", label: "Brand", headingId: "brand-heading" },
  { id: "plan", label: "AI plan", headingId: "plan-heading" },
  { id: "mcp", label: "MCP", headingId: "mcp-heading" },
  { id: "export", label: "Export", headingId: "export-heading" },
];

interface InspectorControl {
  readonly active: InspectorTabId;
  /** Shows a tab now (synchronously), so its contents can be focused right after. */
  readonly show: (tab: InspectorTabId) => void;
  /** Focus mode: the media bin and the inspector are hidden to enlarge the Preview. */
  readonly focusPreview: boolean;
  /** Changes focus mode now (synchronously), so a panel can be focused right after. */
  readonly setFocusPreview: (on: boolean) => void;
}

const InspectorContext = createContext<InspectorControl | null>(null);

export function useInspector(): InspectorControl | null {
  return useContext(InspectorContext);
}

/** The inspector tab that holds a panel heading, if any. */
export function inspectorTabForHeading(headingId: string): InspectorTabId | null {
  return INSPECTOR_TABS.find((tab) => tab.headingId === headingId)?.id ?? null;
}

export function InspectorProvider({ children }: { children: ReactNode }) {
  const [active, setActive] = useState<InspectorTabId>("transcript");
  const [focusPreview, setFocus] = useState(false);
  const show = useCallback((tab: InspectorTabId) => {
    flushSync(() => {
      setFocus(false);
      setActive(tab);
    });
  }, []);
  const setFocusPreview = useCallback((on: boolean) => {
    flushSync(() => setFocus(on));
  }, []);
  const value = useMemo(
    () => ({ active, show, focusPreview, setFocusPreview }),
    [active, show, focusPreview, setFocusPreview],
  );
  return <InspectorContext.Provider value={value}>{children}</InspectorContext.Provider>;
}

/** Small counts that tell the Creator a tab needs attention without opening it. */
function useTabBadges(): Partial<Record<InspectorTabId, number>> {
  const awaiting = useEditorState(
    (state) => state.mcp.toolCalls.filter((call) => call.status === "awaiting_approval").length,
  );
  const rendering = useEditorState(
    (state) =>
      state.renders.jobs.filter(
        (job) =>
          job.status !== "completed" && job.status !== "failed" && job.status !== "cancelled",
      ).length,
  );
  return { mcp: awaiting, export: rendering };
}

export function Inspector({ panels }: { panels: Readonly<Record<InspectorTabId, ReactNode>> }) {
  const control = useInspector();
  const badges = useTabBadges();
  const tabRefs = useRef<Partial<Record<InspectorTabId, HTMLButtonElement | null>>>({});
  if (control === null) throw new Error("Inspector must be inside an InspectorProvider.");
  const { active, show } = control;

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    const index = INSPECTOR_TABS.findIndex((tab) => tab.id === active);
    const last = INSPECTOR_TABS.length - 1;
    const next =
      event.key === "ArrowRight"
        ? index === last
          ? 0
          : index + 1
        : event.key === "ArrowLeft"
          ? index === 0
            ? last
            : index - 1
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? last
              : null;
    if (next === null) return;
    event.preventDefault();
    // Stop editor shortcuts (such as the arrow keys that move the playhead) from also running.
    event.stopPropagation();
    const tab = INSPECTOR_TABS[next];
    if (tab === undefined) return;
    show(tab.id);
    tabRefs.current[tab.id]?.focus();
  }

  return (
    <aside className="inspector" aria-label="Tools">
      <div role="tablist" aria-label="Tools" className="inspector-tabs" onKeyDown={onKeyDown}>
        {INSPECTOR_TABS.map((tab) => {
          const selected = tab.id === active;
          const badge = badges[tab.id] ?? 0;
          return (
            <button
              key={tab.id}
              ref={(element) => {
                tabRefs.current[tab.id] = element;
              }}
              type="button"
              role="tab"
              id={`inspector-tab-${tab.id}`}
              aria-selected={selected}
              aria-controls={`inspector-panel-${tab.id}`}
              tabIndex={selected ? 0 : -1}
              className="inspector-tab"
              onClick={() => show(tab.id)}
            >
              {tab.label}
              {badge > 0 ? (
                <span className="tab-badge">
                  <span aria-hidden="true">{badge}</span>
                  <span className="visually-hidden">
                    {tab.id === "mcp"
                      ? `, ${String(badge)} waiting for approval`
                      : `, ${String(badge)} in progress`}
                  </span>
                </span>
              ) : null}
            </button>
          );
        })}
      </div>
      {INSPECTOR_TABS.map((tab) => (
        <div
          key={tab.id}
          role="tabpanel"
          id={`inspector-panel-${tab.id}`}
          aria-labelledby={`inspector-tab-${tab.id}`}
          className="inspector-panel"
          hidden={tab.id !== active}
        >
          {panels[tab.id]}
        </div>
      ))}
    </aside>
  );
}
