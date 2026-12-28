import { describe, expect, it } from "vitest";

import { readLaunchConfig, SESSION_STORAGE_KEY } from "./launch-config.js";

function environment(hash: string, stored: string | null = null) {
  const storage = new Map<string, string>();
  if (stored !== null) storage.set(SESSION_STORAGE_KEY, stored);
  const replaced: string[] = [];
  return {
    storage,
    replaced,
    env: {
      location: { origin: "http://127.0.0.1:4310", hash, pathname: "/", search: "" },
      storage: {
        getItem: (name: string) => storage.get(name) ?? null,
        setItem: (name: string, value: string) => void storage.set(name, value),
      },
      replaceUrl: (url: string) => void replaced.push(url),
    },
  };
}

describe("launch config", () => {
  const token = "AbCdEf0123456789_-xyz";

  it("moves the session token from the URL fragment into session storage", () => {
    const { env, storage, replaced } = environment(`#session=${token}`);
    expect(readLaunchConfig(env)).toEqual({
      serviceBaseUrl: "http://127.0.0.1:4310",
      sessionToken: token,
    });
    expect(storage.get(SESSION_STORAGE_KEY)).toBe(token);
    expect(replaced).toEqual(["/"]);
  });

  it("reuses a stored token after reload and rejects malformed tokens", () => {
    expect(readLaunchConfig(environment("", token).env)?.sessionToken).toBe(token);
    expect(readLaunchConfig(environment("#session=<script>").env)).toBeNull();
    expect(readLaunchConfig(environment("").env)).toBeNull();
  });
});
