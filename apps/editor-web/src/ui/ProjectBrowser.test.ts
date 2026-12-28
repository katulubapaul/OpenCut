import { describe, expect, it } from "vitest";

import { formatLength, formatUpdatedAt } from "./ProjectBrowser.js";

describe("project card text", () => {
  it("formats a project's length like a video player", () => {
    expect(formatLength(0)).toBe("0:00");
    expect(formatLength(42_900_000)).toBe("0:42");
    expect(formatLength(725_000_000)).toBe("12:05");
    expect(formatLength(3_723_000_000)).toBe("1:02:03");
  });

  it("says how long ago a project changed, then gives the date", () => {
    const now = new Date("2025-03-10T12:00:00Z");
    expect(formatUpdatedAt("2025-03-10T11:59:40Z", now)).toBe("just now");
    expect(formatUpdatedAt("2025-03-10T11:55:00Z", now)).toMatch(/5/);
    expect(formatUpdatedAt("2025-03-10T09:00:00Z", now)).toMatch(/3/);
    expect(formatUpdatedAt("2025-03-01T12:00:00Z", now)).toMatch(/2025/);
    expect(formatUpdatedAt("not a date", now)).toBe("not a date");
  });
});
