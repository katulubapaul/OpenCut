import { describe, expect, it } from "vitest";

import { findInLine, maskPreview, passesLuhn, type OcrWord } from "./detect.js";
import { joinFindings, scannedFrameSize } from "./privacy-scan-service.js";

/** Words of a line as OCR gives them: 20 px per character, from x = 0, a space between. */
function line(text: string, y = 100): OcrWord[] {
  let x = 0;
  return text.split(" ").map((word) => {
    const box = { text: word, x0: x, y0: y, x1: x + word.length * 20, y1: y + 30 };
    x += (word.length + 1) * 20;
    return box;
  });
}

const found = (text: string) =>
  findInLine(line(text)).map((item) => [item.kind, item.text, item.box.x0, item.box.x1]);

describe("finding private text in a line", () => {
  it("finds keys by their prefixes, and only the key part of the line", () => {
    // What Tesseract read from a test frame (its "tuv" for "tUv" included).
    expect(found("export OPENAI_API_KEY=sk-proj-Ab3dEf9GhIjKlMnOpQrStuv")).toEqual([
      ["api_key", "sk-proj-Ab3dEf9GhIjKlMnOpQrStuv", 440, 1060],
    ]);
    expect(found("aws_access_key_id = AKIAIOSFODNN7EXAMPLE")).toEqual([
      ["api_key", "AKIAIOSFODNN7EXAMPLE", 400, 800],
    ]);
    expect(found("token = ghp_16C7e42F292c6912E7710c838347Ae178B4a")[0]?.[1]).toBe(
      "ghp_16C7e42F292c6912E7710c838347Ae178B4a",
    );
    expect(found("Authorization: Bearer eyJhbGciOiJI.eyJzdWIiOiIx.SflKxwRJSMeK")[0]?.[0]).toBe(
      "api_key",
    );
  });

  it("finds a long generated value after a word that names a secret", () => {
    expect(found('"client_secret": "9f8e7d6c5b4a3f2e1d0c"')).toEqual([
      ["api_key", "9f8e7d6c5b4a3f2e1d0c", 360, 760],
    ]);
    // Ordinary words after "key" are not secrets.
    expect(found("The key idea: halves are equal parts")).toEqual([]);
  });

  it("finds passwords, but not ones already shown as dots", () => {
    expect(found("password: Hunter2!")).toEqual([["password", "Hunter2!", 200, 360]]);
    expect(found("Password: ••••••••")).toEqual([]);
    // In an environment file (found missing in a browser check).
    expect(found("DB_PASSWORD=Tr0ub4dor&3")).toEqual([["password", "Tr0ub4dor&3", 240, 460]]);
    // "pin" inside a word is not a PIN.
    expect(found("spinning: yes please")).toEqual([]);
  });

  it("finds emails, card numbers that pass Luhn, and phone numbers", () => {
    expect(found("Signed in as maria.lopez@hillschool.org")[0]?.slice(0, 2)).toEqual([
      "email",
      "maria.lopez@hillschool.org",
    ]);
    // OCR joined the card's groups differently: still one card number.
    expect(found("Card 41111111 11111111 Phone +1 415 555 0134")).toEqual([
      ["card_number", "41111111 11111111", 100, 440],
      ["phone", "+1 415 555 0134", 580, 880],
    ]);
    expect(found("Call (415) 555-0134 today")[0]?.[0]).toBe("phone");
    // Numbers that are not cards or phones.
    expect(found("Order 1234 5678 9012 3456 of 2024, page 12")).toEqual([]);
    expect(found("1/2 + 1/4 = 3/4")).toEqual([]);
    expect(passesLuhn("4111111111111111")).toBe(true);
    expect(passesLuhn("4111111111111112")).toBe(false);
  });

  it("shows only enough of a secret to recognise it", () => {
    expect(maskPreview("sk-proj-Ab3dEf9GhIjKlMnOpQrStuv")).toBe("sk-p…Stuv");
    expect(maskPreview("maria.lopez@hillschool.org")).toBe("ma…@hillschool.org");
    expect(maskPreview("Hunter2!")).toBe("H…!");
    expect(maskPreview("1234")).toBe("••••");
  });
});

describe("joining findings over time", () => {
  const box = (x0: number) => ({ x0, y0: 100, x1: x0 + 200, y1: 130 });

  it("follows a finding while it stays, and ends it when the picture changes without it", () => {
    const joined = joinFindings(
      [
        { atUs: 0, found: [] },
        {
          atUs: 2_000_000,
          found: [{ kind: "api_key", text: "sk-aaaaaaaaaaaaaaaaaaaa", box: box(100) }],
        },
        // Read a little differently, moved 10 px: the same finding.
        {
          atUs: 3_000_000,
          found: [{ kind: "api_key", text: "sk-aaaaaaaaaaaaaaaaaaab", box: box(110) }],
        },
        { atUs: 6_000_000, found: [{ kind: "email", text: "a.b@c.org", box: box(100) }] },
      ],
      8_000_000,
    );
    expect(joined).toEqual([
      // From a second before it was seen until the frame without it.
      {
        kind: "api_key",
        preview: "sk-a…aaaa",
        startUs: 1_000_000,
        endUs: 6_000_000,
        box: { x0: 100, y0: 100, x1: 310, y1: 130 },
      },
      { kind: "email", preview: "a.…@c.org", startUs: 5_000_000, endUs: 8_000_000, box: box(100) },
    ]);
  });

  it("enlarges small frames for reading, as the scan does", () => {
    expect(scannedFrameSize(1280, 720)).toEqual({ width: 2560, height: 1440 });
    expect(scannedFrameSize(1920, 1080)).toEqual({ width: 1920, height: 1080 });
    expect(scannedFrameSize(3840, 2160)).toEqual({ width: 2560, height: 1440 });
  });
});
