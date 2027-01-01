import { describe, expect, it } from "vitest";

import {
  codeLines,
  formatLineRanges,
  MAX_CODE_LINES,
  parseLineRanges,
  tokenizeCode,
  type CodeToken,
} from "./code.js";

/** Tokens as "kind:text", without plain spaces, for short expectations. */
const kinds = (tokens: readonly CodeToken[]) =>
  tokens
    .filter((token) => token.text.trim() !== "")
    .map((token) => `${token.kind}:${token.text.trim()}`);

describe("highlighted line ranges", () => {
  it("reads lists and ranges, in order, without repeats or impossible lines", () => {
    expect(parseLineRanges("2, 4-6")).toEqual([2, 4, 5, 6]);
    expect(parseLineRanges("6-4; 2 2")).toEqual([2, 4, 5, 6]);
    expect(parseLineRanges("0, 3–3, x, 41")).toEqual([3]);
    expect(parseLineRanges(`1-${String(MAX_CODE_LINES + 10)}`)).toHaveLength(MAX_CODE_LINES);
    expect(parseLineRanges("")).toEqual([]);
  });

  it("writes them back briefly", () => {
    expect(formatLineRanges([6, 2, 4, 5])).toBe("2, 4-6");
    expect(formatLineRanges([1, 3])).toBe("1, 3");
    expect(formatLineRanges([])).toBe("");
  });
});

describe("tokenizing code", () => {
  it("colours Python: keywords, function names, strings, numbers and comments", () => {
    const [def, , body] = tokenizeCode(
      'def area(r):\n    """Circle."""\n    return 3.14 * r ** 2  # pi r squared',
      "python",
    );
    expect(kinds(def!)).toEqual([
      "keyword:def",
      "function:area",
      "punctuation:(",
      "plain:r",
      "punctuation:):",
    ]);
    expect(kinds(body!)).toEqual([
      "keyword:return",
      "number:3.14",
      "punctuation:*",
      "plain:r",
      "punctuation:**",
      "number:2",
      "comment:# pi r squared",
    ]);
  });

  it("carries block comments and multi-line strings on to the next lines", () => {
    const lines = tokenizeCode("/* one\n two */ let x = `a\nb` + 1;", "javascript");
    expect(kinds(lines[0]!)).toEqual(["comment:/* one"]);
    expect(kinds(lines[1]!)).toEqual([
      "comment:two */",
      "keyword:let",
      "plain:x",
      "punctuation:=",
      "string:`a",
    ]);
    expect(kinds(lines[2]!)).toEqual(["string:b`", "punctuation:+", "number:1", "punctuation:;"]);
    const python = tokenizeCode('s = """first\nsecond"""\nx = 1', "python");
    expect(kinds(python[1]!)).toEqual(['string:second"""']);
    expect(kinds(python[2]!)).toEqual(["plain:x", "punctuation:=", "number:1"]);
  });

  it("keeps escaped quotes inside strings, and names in words are not numbers", () => {
    expect(kinds(tokenizeCode('x = "say \\"hi\\"" + v2', "javascript")[0]!)).toEqual([
      "plain:x",
      "punctuation:=",
      'string:"say \\"hi\\""',
      "punctuation:+",
      "plain:v2",
    ]);
  });

  it("knows HTML tags and attributes, CSS properties, SQL in any case, shell and JSON", () => {
    expect(kinds(tokenizeCode('<a href="/x">Go</a> <!-- note -->', "html")[0]!)).toEqual([
      "punctuation:<",
      "tag:a",
      "attribute:href",
      "punctuation:=",
      'string:"/x"',
      "punctuation:>",
      "plain:Go",
      "punctuation:</",
      "tag:a",
      "punctuation:>",
      "comment:<!-- note -->",
    ]);
    expect(kinds(tokenizeCode(".card { color: #fff; }", "css")[0]!)).toEqual([
      "tag:.card",
      "punctuation:{",
      "attribute:color",
      "punctuation::",
      "tag:#fff",
      "punctuation:;",
      "punctuation:}",
    ]);
    expect(kinds(tokenizeCode("select Name from T -- all", "sql")[0]!)).toEqual([
      "keyword:select",
      "plain:Name",
      "keyword:from",
      "plain:T",
      "comment:-- all",
    ]);
    expect(kinds(tokenizeCode('echo "$HOME" $# # done', "shell")[0]!)).toEqual([
      "keyword:echo",
      'string:"$HOME"',
      "type:$#",
      "comment:# done",
    ]);
    expect(kinds(tokenizeCode('{"name": "Ada", "age": 36, "ok": true}', "json")[0]!)).toEqual([
      "punctuation:{",
      'attribute:"name"',
      "punctuation::",
      'string:"Ada"',
      "punctuation:,",
      'attribute:"age"',
      "punctuation::",
      "number:36",
      "punctuation:,",
      'attribute:"ok"',
      "punctuation::",
      "keyword:true",
      "punctuation:}",
    ]);
  });

  it("marks types and C preprocessor lines; plain text has no colours", () => {
    expect(kinds(tokenizeCode("#include <stdio.h>", "c")[0]!)[0]).toBe("keyword:#include");
    expect(kinds(tokenizeCode("List<String> names = new ArrayList<>();", "java")[0]!)).toContain(
      "type:String",
    );
    expect(
      tokenizeCode("if (x) { return 1; }", "plain")[0]!.every((token) => token.kind === "plain"),
    ).toBe(true);
  });

  it("expands tabs and keeps every character", () => {
    const text = "\tfor i in range(3):\r\n\t\tprint(i)";
    expect(codeLines(text)).toEqual(["    for i in range(3):", "        print(i)"]);
    const lines = tokenizeCode(text, "python");
    expect(lines.map((line) => line.map((token) => token.text).join(""))).toEqual(codeLines(text));
  });
});
