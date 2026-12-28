import { matchesShortcut, parseShortcut, type KeyboardEventLike } from "./shortcuts.js";

export type CommandGroup = "project" | "history" | "timeline" | "playback" | "view";

export interface CommandDefinition<Context> {
  /** Stable command ID used by shortcuts, menus, and future shortcut customization. */
  readonly id: string;
  /** Visible and accessible name. */
  readonly label: string;
  readonly group: CommandGroup;
  readonly shortcuts: readonly string[];
  /** Run even when focus is in a text field (for example, save). */
  readonly allowInEditableTarget?: boolean;
  /** For toggle commands: whether the option is on. Exposed as `aria-pressed`. */
  pressed?(context: Context): boolean;
  isEnabled(context: Context): boolean;
  run(context: Context): void | Promise<unknown>;
}

export interface CommandRegistry<Context> {
  register(definition: CommandDefinition<Context>): void;
  get(id: string): CommandDefinition<Context> | undefined;
  list(group?: CommandGroup): readonly CommandDefinition<Context>[];
  isEnabled(id: string, context: Context): boolean;
  /** Runs an enabled command; returns false when it is unknown or disabled. */
  execute(id: string, context: Context): Promise<boolean>;
  findByShortcut(
    event: KeyboardEventLike,
    isApple: boolean,
  ): CommandDefinition<Context> | undefined;
}

export function createCommandRegistry<Context>(
  definitions: readonly CommandDefinition<Context>[] = [],
): CommandRegistry<Context> {
  const commands = new Map<string, CommandDefinition<Context>>();
  const shortcutOwners = new Map<string, string>();

  function shortcutKey(shortcut: string): string {
    const parsed = parseShortcut(shortcut);
    return `${parsed.mod ? "mod+" : ""}${parsed.alt ? "alt+" : ""}${parsed.shift ? "shift+" : ""}${parsed.key}`;
  }

  const registry: CommandRegistry<Context> = {
    register(definition) {
      if (commands.has(definition.id)) {
        throw new Error(`Command "${definition.id}" is already registered`);
      }
      const keys = definition.shortcuts.map(shortcutKey);
      for (const key of keys) {
        const owner = shortcutOwners.get(key);
        if (owner !== undefined) {
          throw new Error(`Shortcut "${key}" is already bound to "${owner}"`);
        }
      }
      commands.set(definition.id, definition);
      for (const key of keys) shortcutOwners.set(key, definition.id);
    },

    get: (id) => commands.get(id),

    list(group) {
      const all = [...commands.values()];
      return group === undefined ? all : all.filter((command) => command.group === group);
    },

    isEnabled(id, context) {
      const command = commands.get(id);
      return command !== undefined && command.isEnabled(context);
    },

    async execute(id, context) {
      const command = commands.get(id);
      if (command === undefined || !command.isEnabled(context)) return false;
      await command.run(context);
      return true;
    },

    findByShortcut(event, isApple) {
      for (const command of commands.values()) {
        if (command.shortcuts.some((shortcut) => matchesShortcut(event, shortcut, isApple))) {
          return command;
        }
      }
      return undefined;
    },
  };

  for (const definition of definitions) registry.register(definition);
  return registry;
}
