/**
 * Shortcut strings use `+`-separated modifiers followed by a key, e.g. `Mod+Shift+Z`.
 * `Mod` means Meta on Apple platforms and Control elsewhere.
 */
export interface ParsedShortcut {
  key: string;
  mod: boolean;
  shift: boolean;
  alt: boolean;
}

export interface KeyboardEventLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}

export function parseShortcut(shortcut: string): ParsedShortcut {
  const parts = shortcut
    .split("+")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const key = parts.pop();
  if (key === undefined) throw new Error(`Invalid shortcut: "${shortcut}"`);
  const modifiers = new Set(parts.map((part) => part.toLowerCase()));
  for (const modifier of modifiers) {
    if (!["mod", "shift", "alt"].includes(modifier)) {
      throw new Error(`Unsupported modifier "${modifier}" in shortcut "${shortcut}"`);
    }
  }
  return {
    key: key.toLowerCase(),
    mod: modifiers.has("mod"),
    shift: modifiers.has("shift"),
    alt: modifiers.has("alt"),
  };
}

export function matchesShortcut(
  event: KeyboardEventLike,
  shortcut: string,
  isApple: boolean,
): boolean {
  const parsed = parseShortcut(shortcut);
  const mod = isApple ? event.metaKey : event.ctrlKey;
  const otherMod = isApple ? event.ctrlKey : event.metaKey;
  return (
    event.key.toLowerCase() === parsed.key &&
    mod === parsed.mod &&
    !otherMod &&
    event.shiftKey === parsed.shift &&
    event.altKey === parsed.alt
  );
}

function displayKey(key: string): string {
  return key.length === 1 ? key.toUpperCase() : key.charAt(0).toUpperCase() + key.slice(1);
}

/** Formats a shortcut for the `aria-keyshortcuts` attribute (WAI-ARIA key names). */
export function toAriaKeyShortcut(shortcut: string, isApple: boolean): string {
  const parsed = parseShortcut(shortcut);
  const parts: string[] = [];
  if (parsed.mod) parts.push(isApple ? "Meta" : "Control");
  if (parsed.alt) parts.push("Alt");
  if (parsed.shift) parts.push("Shift");
  parts.push(displayKey(parsed.key));
  return parts.join("+");
}

/** Formats a shortcut for visible hints, e.g. `Ctrl+Shift+Z` or `⌘⇧Z`. */
export function toDisplayShortcut(shortcut: string, isApple: boolean): string {
  const parsed = parseShortcut(shortcut);
  if (isApple) {
    return `${parsed.mod ? "⌘" : ""}${parsed.alt ? "⌥" : ""}${parsed.shift ? "⇧" : ""}${displayKey(parsed.key)}`;
  }
  const parts: string[] = [];
  if (parsed.mod) parts.push("Ctrl");
  if (parsed.alt) parts.push("Alt");
  if (parsed.shift) parts.push("Shift");
  parts.push(displayKey(parsed.key));
  return parts.join("+");
}

export function isApplePlatform(
  navigatorLike: { platform?: string; userAgent?: string } | undefined,
): boolean {
  const source = `${navigatorLike?.platform ?? ""} ${navigatorLike?.userAgent ?? ""}`;
  return /Mac|iPhone|iPad|iPod/i.test(source);
}
