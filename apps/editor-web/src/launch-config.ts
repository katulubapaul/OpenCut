export interface LaunchConfig {
  serviceBaseUrl: string;
  sessionToken: string;
}

export interface LaunchEnvironment {
  location: Pick<Location, "origin" | "hash" | "pathname" | "search">;
  storage: Pick<Storage, "getItem" | "setItem">;
  replaceUrl(url: string): void;
}

export const SESSION_STORAGE_KEY = "opencut.sessionToken";
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,512}$/;

/**
 * Reads the per-launch session token. The local service opens the editor at
 * `/#session=<token>`; the fragment never reaches the server or the Referer header.
 * The token is moved into sessionStorage (scoped to this tab) and removed from the URL
 * so it does not persist in browser history. Returns null when no valid token exists.
 */
export function readLaunchConfig(environment: LaunchEnvironment): LaunchConfig | null {
  const { location, storage } = environment;
  const fragment = new URLSearchParams(location.hash.replace(/^#/, ""));
  const fromFragment = fragment.get("session");

  let token: string | null = null;
  if (fromFragment !== null && TOKEN_PATTERN.test(fromFragment)) {
    token = fromFragment;
    storage.setItem(SESSION_STORAGE_KEY, token);
  }
  if (fromFragment !== null) {
    fragment.delete("session");
    const rest = fragment.toString();
    environment.replaceUrl(
      `${location.pathname}${location.search}${rest.length > 0 ? `#${rest}` : ""}`,
    );
  }
  if (token === null) {
    const stored = storage.getItem(SESSION_STORAGE_KEY);
    token = stored !== null && TOKEN_PATTERN.test(stored) ? stored : null;
  }
  return token === null ? null : { serviceBaseUrl: location.origin, sessionToken: token };
}
