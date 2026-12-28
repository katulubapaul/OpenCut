import { useEffect } from "react";

import { useEditor } from "./editor-context.js";

function isEditableTarget(target: EventTarget | null): boolean {
  if (typeof HTMLElement === "undefined" || !(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName);
}

/** Routes global key presses to registry commands by shortcut. */
export function useKeyboardShortcuts(
  target: Pick<Window, "addEventListener" | "removeEventListener">,
): void {
  const { registry, commandContext, isApple } = useEditor();

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent): void {
      if (event.defaultPrevented || event.repeat) return;
      const command = registry.findByShortcut(event, isApple);
      if (command === undefined) return;
      if (isEditableTarget(event.target) && command.allowInEditableTarget !== true) return;
      // Claim the shortcut even when disabled so the browser does not act on it (e.g. Ctrl+S).
      event.preventDefault();
      void registry.execute(command.id, commandContext);
    }
    target.addEventListener("keydown", onKeyDown);
    return () => target.removeEventListener("keydown", onKeyDown);
  }, [target, registry, commandContext, isApple]);
}
