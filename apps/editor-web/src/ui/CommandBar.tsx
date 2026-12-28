import type { CommandGroup } from "../commands/command-registry.js";
import { toAriaKeyShortcut, toDisplayShortcut } from "../commands/shortcuts.js";
import { useEditor, useEditorState } from "./editor-context.js";
import { commandIcon } from "./icons.js";

export interface CommandBarProps {
  label: string;
  groups: readonly CommandGroup[];
  /**
   * "icons" shows only the icon of commands that have one; the command name stays the
   * accessible name and appears as a tooltip. "text" (the default) shows the name.
   */
  display?: "icons" | "text";
  className?: string;
}

/** A toolbar of registry commands; the same command IDs back keyboard shortcuts. */
export function CommandBar({ label, groups, display = "text", className }: CommandBarProps) {
  const { registry, commandContext, isApple } = useEditor();
  // Re-render whenever state changes because enablement is derived from it.
  useEditorState((state) => state);
  const commands = groups.flatMap((group) => registry.list(group));

  return (
    <div
      role="toolbar"
      aria-label={label}
      className={["command-bar", className].filter(Boolean).join(" ")}
      data-display={display}
    >
      {commands.map((command, index) => {
        const enabled = command.isEnabled(commandContext);
        const firstShortcut = command.shortcuts[0];
        const pressed = command.pressed?.(commandContext);
        const icon = display === "icons" ? commandIcon(command.id, pressed) : null;
        // A small gap marks where one group of commands ends and the next begins.
        const startsGroup = index > 0 && commands[index - 1]?.group !== command.group;
        return (
          <button
            key={command.id}
            type="button"
            className={icon === null ? undefined : "icon-button"}
            data-command-id={command.id}
            data-starts-group={startsGroup ? "true" : undefined}
            disabled={!enabled}
            aria-pressed={pressed}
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
            {icon === null ? (
              command.label
            ) : (
              <>
                {icon}
                <span className="visually-hidden">{command.label}</span>
              </>
            )}
          </button>
        );
      })}
    </div>
  );
}
