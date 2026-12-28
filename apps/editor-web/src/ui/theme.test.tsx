// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { applyTheme, initialTheme, saveTheme, THEME_STORAGE_KEY, ThemeToggle } from "./theme.js";

function environment(saved: string | null, prefersLight: boolean) {
  const values = new Map<string, string>(saved === null ? [] : [[THEME_STORAGE_KEY, saved]]);
  const attributes = new Map<string, string>();
  return {
    values,
    attributes,
    storage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value),
    },
    prefersLight: () => prefersLight,
    root: { setAttribute: (name: string, value: string) => void attributes.set(name, value) },
  };
}

beforeEach(() => {
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute("data-theme");
});

describe("theme choice", () => {
  it("follows the system until the Creator chooses", () => {
    expect(initialTheme(environment(null, true))).toBe("light");
    expect(initialTheme(environment(null, false))).toBe("dark");
    expect(initialTheme(environment("dark", true))).toBe("dark");
    expect(initialTheme(environment("light", false))).toBe("light");
    // Anything else in storage is ignored.
    expect(initialTheme(environment("purple", true))).toBe("light");
  });

  it("saves the choice and sets it on the page root", () => {
    const env = environment(null, false);
    saveTheme("light", env);
    applyTheme("light", env);
    expect(env.values.get(THEME_STORAGE_KEY)).toBe("light");
    expect(env.attributes.get("data-theme")).toBe("light");
  });

  it("still works when storage is unavailable", () => {
    const broken = {
      ...environment(null, true),
      storage: {
        getItem: () => {
          throw new Error("blocked");
        },
        setItem: () => {
          throw new Error("blocked");
        },
      },
    };
    expect(initialTheme(broken)).toBe("light");
    expect(() => saveTheme("dark", broken)).not.toThrow();
  });
});

describe("ThemeToggle", () => {
  it("switches the theme, names the theme it switches to, and remembers it", () => {
    window.localStorage.setItem(THEME_STORAGE_KEY, "dark");
    render(<ThemeToggle />);
    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");
    fireEvent.click(screen.getByRole("button", { name: "Switch to the light theme" }));
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");
    expect(window.localStorage.getItem(THEME_STORAGE_KEY)).toBe("light");
    expect(screen.getByRole("button", { name: "Switch to the dark theme" })).toBeTruthy();
  });
});
