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
 * Browser permissions the editor uses: fullscreen, copying, the microphone (voice-overs
 * and screen recordings), the camera and screen capture (screen recordings). Location,
 * notifications, and everything else are refused.
 */
const ALLOWED_PERMISSIONS = new Set(["fullscreen", "clipboard-sanitized-write", "display-capture"]);

/**
 * `mediaTypes` are the kinds of device a `media` request asks for: the microphone
 * ("audio") and the camera ("video"). A request that does not say is refused.
 */
export function allowPermission(
  permission: string,
  requestingUrl: string,
  serviceOrigin: string,
  mediaTypes: readonly string[] = [],
): boolean {
  if (!isAppUrl(requestingUrl, serviceOrigin)) return false;
  if (permission === "media") {
    return (
      mediaTypes.length > 0 && mediaTypes.every((type) => type === "audio" || type === "video")
    );
  }
  return ALLOWED_PERMISSIONS.has(permission);
}

/** The address that opens the editor with this launch's session. */
export function editorUrl(serviceOrigin: string, sessionToken: string): string {
  return `${serviceOrigin}/#session=${encodeURIComponent(sessionToken)}`;
}
