import { fireEvent, screen } from "@testing-library/react";

/**
 * Opens a tab of the inspector, as a Creator would before using that tool. The tab's
 * accessible name may carry a badge (for example "MCP, 1 waiting for approval"), so the
 * label is matched as a prefix.
 */
export function showTool(label: string): void {
  const escaped = label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  fireEvent.click(screen.getByRole("tab", { name: new RegExp(`^${escaped}\\b`) }));
}
