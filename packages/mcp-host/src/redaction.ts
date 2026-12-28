/*
 * Removes Credential values from text and nested data before anything is shown, stored,
 * or logged. Values shorter than 4 characters are not searched for, to avoid replacing
 * ordinary text; such values are refused when a server is configured.
 */

export const REDACTED = "[redacted]";
export const MIN_SECRET_LENGTH = 4;

function usable(secrets: readonly string[]): string[] {
  return [...new Set(secrets.filter((secret) => secret.length >= MIN_SECRET_LENGTH))].sort(
    (a, b) => b.length - a.length,
  );
}

export function redactText(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of usable(secrets)) result = result.split(secret).join(REDACTED);
  return result;
}

/** Redacts strings and object keys, recursively. Cycles are replaced with REDACTED. */
export function redactValue(value: unknown, secrets: readonly string[]): unknown {
  const list = usable(secrets);
  const seen = new WeakSet<object>();
  const visit = (item: unknown): unknown => {
    if (typeof item === "string") return redactText(item, list);
    if (typeof item !== "object" || item === null) return item;
    if (seen.has(item)) return REDACTED;
    seen.add(item);
    if (Array.isArray(item)) return item.map(visit);
    return Object.fromEntries(
      Object.entries(item as Record<string, unknown>).map(([key, child]) => [
        redactText(key, list),
        visit(child),
      ]),
    );
  };
  return visit(value);
}
