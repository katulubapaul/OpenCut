/*
 * What the editor window may do. It shows only OpenCut's own pages from the Local
 * Service; everything else is refused, or opened in the person's web browser when it is
 * an ordinary web link (such as a licence or help page).
 */

/** True for pages of the Local Service the window may show. */
export function isAppUrl(url: string, serviceOrigin: string): boolean {
  try {
    return new URL(url).origin === serviceOrigin;
  } catch {
    return false;
  }
}

/**
 * True for requests the window may make: to the Local Service (pages, API, and its
 * WebSocket for live updates), and to in-page blob: and data: URLs. The page's own
 * Content-Security-Policy says the same; this also covers anything the policy misses.
 */
export function isServiceRequest(url: string, serviceOrigin: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (
    parsed.protocol === "blob:" ||
    parsed.protocol === "data:" ||
    parsed.protocol === "devtools:"
  ) {
    return true;
  }
  if (parsed.protocol === "ws:") {
    return `http://${parsed.host}` === serviceOrigin;
  }
  return parsed.origin === serviceOrigin;
}

/** An http or https link to open in the web browser instead, or null to refuse it. */
export function externalLink(url: string, serviceOrigin: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.origin === serviceOrigin) return null;
  return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.toString() : null;
}

/**
 * Browser permissions the editor uses. Everything else (camera, location, notifications,
 * and so on) is refused. The microphone will be added with voice-over recording.
 */
const ALLOWED_PERMISSIONS = new Set(["fullscreen", "clipboard-sanitized-write"]);

export function allowPermission(
  permission: string,
  requestingUrl: string,
  serviceOrigin: string,
): boolean {
  return ALLOWED_PERMISSIONS.has(permission) && isAppUrl(requestingUrl, serviceOrigin);
}

/** The address that opens the editor with this launch's session. */
export function editorUrl(serviceOrigin: string, sessionToken: string): string {
  return `${serviceOrigin}/#session=${encodeURIComponent(sessionToken)}`;
}
