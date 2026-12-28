import { useEffect, useState } from "react";

import { Icon } from "./icons.js";

/*
 * Light and dark themes. The Creator's choice is kept in localStorage; without one,
 * OpenCut follows the system setting. The theme is the `data-theme` attribute on the
 * root element, which the design tokens in styles.css read.
 */

export type Theme = "light" | "dark";
export const THEME_STORAGE_KEY = "opencut.theme";

export interface ThemeEnvironment {
  readonly storage: Pick<Storage, "getItem" | "setItem">;
  /** True when the system prefers a light appearance. */
  readonly prefersLight: () => boolean;
  readonly root: Pick<HTMLElement, "setAttribute">;
}

function browserEnvironment(): ThemeEnvironment {
  return {
    storage: window.localStorage,
    prefersLight: () => window.matchMedia?.("(prefers-color-scheme: light)").matches ?? false,
    root: document.documentElement,
  };
}

/** The saved choice, else the system's preference. */
export function initialTheme(environment: ThemeEnvironment = browserEnvironment()): Theme {
  let saved: string | null = null;
  try {
    saved = environment.storage.getItem(THEME_STORAGE_KEY);
  } catch {
    // Storage can be unavailable (private windows, policies); the system decides then.
  }
  if (saved === "light" || saved === "dark") return saved;
  return environment.prefersLight() ? "light" : "dark";
}

export function applyTheme(
  theme: Theme,
  environment: ThemeEnvironment = browserEnvironment(),
): void {
  environment.root.setAttribute("data-theme", theme);
}

export function saveTheme(
  theme: Theme,
  environment: ThemeEnvironment = browserEnvironment(),
): void {
  try {
    environment.storage.setItem(THEME_STORAGE_KEY, theme);
  } catch {
    // The theme still changes for this window.
  }
}

/** A button in the top bar that switches between the light and dark themes. */
export function ThemeToggle() {
  const [theme, setTheme] = useState<Theme>(() => initialTheme());
  useEffect(() => applyTheme(theme), [theme]);
  const next: Theme = theme === "dark" ? "light" : "dark";
  return (
    <button
      type="button"
      className="icon-button theme-toggle"
      title={`Switch to the ${next} theme`}
      onClick={() => {
        saveTheme(next);
        setTheme(next);
      }}
    >
      <Icon name={next === "light" ? "sun" : "moon"} />
      <span className="visually-hidden">Switch to the {next} theme</span>
    </button>
  );
}
