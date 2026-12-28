import type { CommandGroup } from "../commands/command-registry.js";
import { toAriaKeyShortcut, toDisplayShortcut } from "../commands/shortcuts.js";
import { useEditor, useEditorState } from "./editor-context.js";

export interface CommandBarProps {
  label: string;
  groups: readonly CommandGroup[];
}

/** A toolbar of registry commands; the same command IDs back keyboard shortcuts. */
export function CommandBar({ label, groups }: CommandBarProps) {
  const { registry, commandContext, isApple } = useEditor();
  // Re-render whenever state changes because enablement is derived from it.
  useEditorState((state) => state);
  const commands = groups.flatMap((group) => registry.list(group));

  return (
    <div role="toolbar" aria-label={label} className="command-bar">
      {commands.map((command) => {
        const enabled = command.isEnabled(commandContext);
        const firstShortcut = command.shortcuts[0];
        return (
          <button
            key={command.id}
            type="button"
            data-command-id={command.id}
            disabled={!enabled}
            aria-pressed={command.pressed?.(commandContext)}
            aria-keyshortcuts={
              command.shortcuts.length > 0
                ? command.shortcuts
                    .map((shortcut) => toAriaKeyShortcut(shortcut, isApple))
                    .join(" ")
                : undefined
            }
            title={
              firstShortcut === undefined
                ? command.label
                : `${command.label} (${toDisplayShortcut(firstShortcut, isApple)})`
            }
            onClick={() => void registry.execute(command.id, commandContext)}
          >
            {command.label}
          </button>
        );
      })}
    </div>
  );
}
