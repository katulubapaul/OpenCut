import { describe, expect, it } from "vitest";

import { ServiceError } from "./errors.js";
import {
  assertLoopbackBindHost,
  generateSessionToken,
  isLoopbackAddress,
  LoopbackBindingError,
  normalizeAllowedOrigin,
  parseBearerToken,
  sessionTokensMatch,
  verifyOrigin,
  verifySessionToken,
} from "./security.js";

describe("loopback binding rules", () => {
  it("accepts only literal loopback bind addresses", () => {
    expect(() => assertLoopbackBindHost("127.0.0.1")).not.toThrow();
    expect(() => assertLoopbackBindHost("::1")).not.toThrow();

    for (const host of ["0.0.0.0", "::", "localhost", "192.168.1.10", "127.0.0.2", ""]) {
      expect(() => assertLoopbackBindHost(host)).toThrow(LoopbackBindingError);
    }
  });

  it("recognizes loopback remote addresses, including IPv4-mapped IPv6", () => {
    for (const address of ["127.0.0.1", "127.5.6.7", "::1", "::ffff:127.0.0.1"]) {
      expect(isLoopbackAddress(address)).toBe(true);
    }
    for (const address of [undefined, "10.0.0.1", "::ffff:10.0.0.1", "fe80::1", "0.0.0.0"]) {
      expect(isLoopbackAddress(address)).toBe(false);
    }
  });
});

describe("session tokens", () => {
  it("generates distinct 256-bit URL-safe tokens", () => {
    const tokens = new Set(Array.from({ length: 50 }, () => generateSessionToken()));
    expect(tokens.size).toBe(50);
    for (const token of tokens) {
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    }
  });

  it("parses bearer headers and compares tokens", () => {
    const token = generateSessionToken();
    expect(parseBearerToken(undefined)).toBeNull();
    expect(parseBearerToken(`Bearer ${token}`)).toBe(token);
    expect(parseBearerToken(`Basic ${token}`)).toBeUndefined();
    expect(sessionTokensMatch(token, token)).toBe(true);
    expect(sessionTokensMatch(token, `${token}x`)).toBe(false);
  });

  it("distinguishes missing and invalid tokens with stable codes", () => {
    const token = generateSessionToken();
    expect(() => verifySessionToken(token, `Bearer ${token}`)).not.toThrow();
    expect(() => verifySessionToken(token, undefined)).toThrow(
      expect.objectContaining({ status: 401, code: "SESSION_TOKEN_REQUIRED" }),
    );
    expect(() => verifySessionToken(token, `Bearer ${generateSessionToken()}`)).toThrow(
      expect.objectContaining({ status: 401, code: "SESSION_TOKEN_INVALID" }),
    );
  });
});

describe("origin rules", () => {
  it("accepts only loopback origins in configuration", () => {
    expect(normalizeAllowedOrigin("http://localhost:5173/")).toBe("http://localhost:5173");
    expect(normalizeAllowedOrigin("http://[::1]:5173")).toBe("http://[::1]:5173");

    for (const origin of [
      "https://example.com",
      "http://127.0.0.1:5173/app",
      "file:///tmp",
      "not a url",
    ]) {
      expect(() => normalizeAllowedOrigin(origin)).toThrow(TypeError);
    }
  });

  it("rejects origins outside the allow list, including the opaque null origin", () => {
    const policy = {
      allowedOrigins: new Set(["http://127.0.0.1:4000"]),
      allowedHosts: new Set<string>(),
    };
    expect(verifyOrigin(policy, undefined)).toBeNull();
    expect(verifyOrigin(policy, "http://127.0.0.1:4000")).toBe("http://127.0.0.1:4000");

    for (const origin of ["null", "http://evil.example", "http://127.0.0.1:4001"]) {
      expect(() => verifyOrigin(policy, origin)).toThrow(ServiceError);
    }
  });
});
