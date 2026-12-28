import { describe, expect, it } from "vitest";

import { diagnosticTail, redactDiagnosticText } from "./redaction.js";

describe("redactDiagnosticText", () => {
  it("keeps project-relative paths and removes other Windows paths and env values", () => {
    const text = [
      "file:C:\\Users\\Creator\\OpenCut\\projects\\p1\\proxies\\a.mp4: Invalid data found",
      "Opening C:/Users/Creator/OpenCut/projects/p1/renders/out.mp4",
      "Could not open C:\\Users\\Creator\\Documents\\Private Notes\\x.txt",
      "\\\\server\\share\\clip.mov failed",
      "token=sk-live-123456 Stream #0:0: Audio: pcm_s16le, 8000 Hz, 128 kb/s",
    ].join("\n");

    const redacted = redactDiagnosticText(text, {
      roots: [{ path: "C:\\Users\\Creator\\OpenCut\\projects\\p1", label: "<project>" }],
      values: ["sk-live-123456"],
      platform: "win32",
    });

    expect(redacted).toContain("file:<project>\\proxies\\a.mp4: Invalid data found");
    expect(redacted).toContain("Opening <project>/renders/out.mp4");
    expect(redacted).toContain("Could not open <path>");
    expect(redacted.split("\n")[3]).toBe("<path>");
    expect(redacted).toContain("token=<redacted> Stream #0:0: Audio: pcm_s16le, 8000 Hz, 128 kb/s");
    expect(redacted).not.toMatch(/Creator|server|sk-live/);
  });

  it("matches roots case-insensitively on Windows only", () => {
    const context = {
      roots: [{ path: "C:\\Data\\Project", label: "<project>" }],
      values: [],
    };
    expect(
      redactDiagnosticText("c:\\data\\project\\a.wav", { ...context, platform: "win32" }),
    ).toBe("<project>\\a.wav");
  });

  it("redacts POSIX paths outside roots without touching ratios or labels", () => {
    const redacted = redactDiagnosticText(
      "/home/creator/project/temp/a.wav and /etc/passwd at 30000/1001 fps, N/A",
      {
        roots: [{ path: "/home/creator/project", label: "<project>" }],
        values: [],
        platform: "linux",
      },
    );
    expect(redacted).toBe("<project>/temp/a.wav and <path> at 30000/1001 fps, N/A");
  });

  it("strips ANSI escapes and control characters", () => {
    expect(
      redactDiagnosticText("\u001b[31mred\u001b[0m\u0007 text", {
        roots: [],
        values: [],
        platform: "linux",
      }),
    ).toBe("red text");
  });
});

describe("diagnosticTail", () => {
  it("keeps the end of long output starting on a line boundary", () => {
    const text = Array.from({ length: 100 }, (_, index) => `line ${index}`).join("\n");
    const tail = diagnosticTail(text, 30);
    expect(tail.truncated).toBe(true);
    expect(tail.text.endsWith("line 99")).toBe(true);
    expect(tail.text.startsWith("line ")).toBe(true);
    expect(tail.text.length).toBeLessThanOrEqual(30);
  });
});
