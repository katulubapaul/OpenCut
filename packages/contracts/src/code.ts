/*
 * Code callouts: a block of source code on a panel, with syntax colours, line numbers and
 * highlighted lines, for programming lessons. The colours come from a small tokenizer
 * here, so the Preview and the export colour every character the same. It knows the
 * languages taught most (Python, JavaScript and TypeScript, Java, C, C++, C#, Go, Rust,
 * HTML, CSS, SQL, shell and JSON) well enough for slides: keywords, strings, comments,
 * numbers, function names and types. It is not a parser.
 */

export const CODE_LANGUAGES = [
  "plain",
  "python",
  "javascript",
  "typescript",
  "java",
  "c",
  "cpp",
  "csharp",
  "go",
  "rust",
  "html",
  "css",
  "sql",
  "shell",
  "json",
] as const;
export type CodeLanguage = (typeof CODE_LANGUAGES)[number];

export const CODE_LANGUAGE_NAMES: Readonly<Record<CodeLanguage, string>> = {
  plain: "Plain text",
  python: "Python",
  javascript: "JavaScript",
  typescript: "TypeScript",
  java: "Java",
  c: "C",
  cpp: "C++",
  csharp: "C#",
  go: "Go",
  rust: "Rust",
  html: "HTML",
  css: "CSS",
  sql: "SQL",
  shell: "Shell",
  json: "JSON",
};

export const CODE_THEMES = ["dark", "light"] as const;
export type CodeTheme = (typeof CODE_THEMES)[number];

/** Most lines and characters in one callout: more would be too small to read. */
export const MAX_CODE_LINES = 40;
export const MAX_CODE_CHARS = 4_000;

export interface CodeSettings {
  readonly text: string;
  readonly language: CodeLanguage;
  /** Line numbers (from 1) drawn on a band; the other lines are dimmed when there are any. */
  readonly highlightLines: number[];
  readonly theme: CodeTheme;
  readonly lineNumbers: boolean;
}

export type CodeTokenKind =
  | "plain"
  | "keyword"
  | "string"
  | "comment"
  | "number"
  | "function"
  | "type"
  | "tag"
  | "attribute"
  | "punctuation";

export interface CodeToken {
  readonly kind: CodeTokenKind;
  readonly text: string;
}

/** The colours of each theme: the panel, line numbers, and each kind of token. */
export const CODE_THEME_COLORS: Readonly<
  Record<
    CodeTheme,
    {
      readonly background: string;
      readonly lineNumber: string;
      readonly tokens: Readonly<Record<CodeTokenKind, string>>;
    }
  >
> = {
  dark: {
    background: "#1e1f29",
    lineNumber: "#6b7089",
    tokens: {
      plain: "#e6e6ef",
      keyword: "#c792ea",
      string: "#c3e88d",
      comment: "#7f8599",
      number: "#f78c6c",
      function: "#82aaff",
      type: "#ffcb6b",
      tag: "#f07178",
      attribute: "#ffcb6b",
      punctuation: "#89ddff",
    },
  },
  light: {
    background: "#fafafa",
    lineNumber: "#9ea3b0",
    tokens: {
      plain: "#24292f",
      keyword: "#8250df",
      string: "#0a7d32",
      comment: "#6e7781",
      number: "#b35900",
      function: "#0550ae",
      type: "#953800",
      tag: "#cf222e",
      attribute: "#953800",
      punctuation: "#57606a",
    },
  },
};

/** "2, 4-6" gives 2, 4, 5 and 6. Numbers out of 1 to MAX_CODE_LINES and other text are left out. */
export function parseLineRanges(text: string): number[] {
  const lines = new Set<number>();
  for (const part of text.split(/[,;\s]+/)) {
    const match = /^(\d+)(?:\s*[-–]\s*(\d+))?$/.exec(part.trim());
    if (match === null) continue;
    const from = Number(match[1]);
    const to = match[2] === undefined ? from : Number(match[2]);
    for (let line = Math.min(from, to); line <= Math.max(from, to); line += 1) {
      if (line >= 1 && line <= MAX_CODE_LINES) lines.add(line);
    }
  }
  return [...lines].sort((a, b) => a - b);
}

/** 2, 4, 5, 6 gives "2, 4-6". */
export function formatLineRanges(lines: readonly number[]): string {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const parts: string[] = [];
  let start = sorted[0];
  let previous = start;
  for (const line of [...sorted.slice(1), Number.NaN]) {
    if (start === undefined || previous === undefined) break;
    if (line === previous + 1) {
      previous = line;
      continue;
    }
    parts.push(start === previous ? String(start) : `${String(start)}-${String(previous)}`);
    start = line;
    previous = line;
  }
  return parts.join(", ");
}

/** The lines of a callout, with tabs as 4 spaces and no trailing carriage returns. */
export function codeLines(text: string): string[] {
  return text.replace(/\t/g, "    ").split(/\r?\n/).slice(0, MAX_CODE_LINES);
}

const words = (list: string): ReadonlySet<string> => new Set(list.split(" "));

const C_LIKE =
  "if else for while do switch case default break continue return goto sizeof typedef struct union enum const static extern volatile register inline void";
const KEYWORDS: Readonly<Partial<Record<CodeLanguage, ReadonlySet<string>>>> = {
  python: words(
    "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case self print len range",
  ),
  javascript: words(
    "var let const function return if else for while do switch case default break continue new delete typeof instanceof in of class extends super this null undefined true false try catch finally throw async await yield import export from as static get set void",
  ),
  typescript: words(
    "var let const function return if else for while do switch case default break continue new delete typeof instanceof in of class extends super this null undefined true false try catch finally throw async await yield import export from as static get set void interface type enum implements private public protected readonly abstract declare namespace keyof infer is satisfies string number boolean any unknown never",
  ),
  java: words(
    `${C_LIKE} class interface extends implements new this super null true false try catch finally throw throws import package public private protected abstract final synchronized native transient instanceof boolean byte char short int long float double var record`,
  ),
  c: words(`${C_LIKE} int char short long float double signed unsigned NULL true false bool`),
  cpp: words(
    `${C_LIKE} int char short long float double signed unsigned bool true false nullptr class namespace using template typename public private protected virtual override new delete this try catch throw auto constexpr include`,
  ),
  csharp: words(
    `${C_LIKE} class interface namespace using new this base null true false try catch finally throw public private protected internal abstract sealed override virtual readonly async await var int string bool double float long char object void foreach in is as get set`,
  ),
  go: words(
    "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var nil true false int string bool float64 error byte rune",
  ),
  rust: words(
    "as async await break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while dyn Some None Ok Err",
  ),
  sql: words(
    "select from where and or not insert into values update set delete create table drop alter add primary key foreign references join left right inner outer on group by order asc desc having limit offset as distinct null is in like between count sum avg min max union all case when then else end index view default unique",
  ),
  shell: words(
    "if then else elif fi for in do done while until case esac function return export local echo cd ls sudo exit set unset source alias read true false",
  ),
  css: words("important inherit initial unset none auto"),
  json: words("true false null"),
};

/** Comment and string syntax of each language. */
interface Syntax {
  readonly line: readonly string[];
  readonly block: readonly (readonly [string, string])[];
  readonly quotes: readonly string[];
}
const SYNTAX: Readonly<Record<CodeLanguage, Syntax>> = {
  plain: { line: [], block: [], quotes: [] },
  python: { line: ["#"], block: [], quotes: ['"""', "'''", '"', "'"] },
  javascript: { line: ["//"], block: [["/*", "*/"]], quotes: ['"', "'", "`"] },
  typescript: { line: ["//"], block: [["/*", "*/"]], quotes: ['"', "'", "`"] },
  java: { line: ["//"], block: [["/*", "*/"]], quotes: ['"', "'"] },
  c: { line: ["//"], block: [["/*", "*/"]], quotes: ['"', "'"] },
  cpp: { line: ["//"], block: [["/*", "*/"]], quotes: ['"', "'"] },
  csharp: { line: ["//"], block: [["/*", "*/"]], quotes: ['"', "'"] },
  go: { line: ["//"], block: [["/*", "*/"]], quotes: ['"', "'", "`"] },
  rust: { line: ["//"], block: [["/*", "*/"]], quotes: ['"'] },
  html: { line: [], block: [["<!--", "-->"]], quotes: ['"', "'"] },
  css: { line: [], block: [["/*", "*/"]], quotes: ['"', "'"] },
  sql: { line: ["--"], block: [["/*", "*/"]], quotes: ["'", '"'] },
  shell: { line: ["#"], block: [], quotes: ['"', "'"] },
  json: { line: [], block: [], quotes: ['"'] },
};

/** What is still open at the end of a line: a block comment or a multi-line string. */
type Open = { readonly kind: "comment" | "string"; readonly close: string } | null;

/**
 * Splits each line of code into coloured tokens. Block comments and multi-line strings
 * (Python's triple quotes, JavaScript's template strings) carry on to the next lines.
 */
export function tokenizeCode(text: string, language: CodeLanguage): CodeToken[][] {
  const syntax = SYNTAX[language];
  const keywords = KEYWORDS[language] ?? new Set<string>();
  const caseless = language === "sql";
  let open: Open = null;
  if (language === "plain") {
    return codeLines(text).map((line) =>
      line.length === 0 ? [] : [{ kind: "plain", text: line }],
    );
  }
  return codeLines(text).map((line) => {
    const tokens: CodeToken[] = [];
    const push = (kind: CodeTokenKind, value: string) => {
      if (value.length === 0) return;
      const last = tokens.at(-1);
      if (last !== undefined && last.kind === kind) {
        tokens[tokens.length - 1] = { kind, text: last.text + value };
      } else tokens.push({ kind, text: value });
    };
    let i = 0;
    // HTML: inside a tag, names are tags and name= are attributes.
    let inTag = false;
    while (i < line.length) {
      if (open !== null) {
        const end = line.indexOf(open.close, i);
        if (end === -1) {
          push(open.kind, line.slice(i));
          i = line.length;
          break;
        }
        push(open.kind, line.slice(i, end + open.close.length));
        i = end + open.close.length;
        open = null;
        continue;
      }
      const rest = line.slice(i);
      const lineComment = syntax.line.find((start) => rest.startsWith(start));
      // A shell "#" only starts a comment at the start of a word (not in "$#" or "a#b").
      if (
        lineComment !== undefined &&
        !(language === "shell" && i > 0 && !/\s/.test(line[i - 1] ?? ""))
      ) {
        push("comment", rest);
        break;
      }
      const block = syntax.block.find(([start]) => rest.startsWith(start));
      if (block !== undefined) {
        open = { kind: "comment", close: block[1] };
        push("comment", block[0]);
        i += block[0].length;
        continue;
      }
      const quote = syntax.quotes.find((start) => rest.startsWith(start));
      if (quote !== undefined) {
        let j = i + quote.length;
        let closed = false;
        while (j < line.length) {
          if (line[j] === "\\" && quote.length === 1) {
            j += 2;
            continue;
          }
          if (line.startsWith(quote, j)) {
            j += quote.length;
            closed = true;
            break;
          }
          j += 1;
        }
        const value = line.slice(i, Math.min(j, line.length));
        // JSON keys (a string before a colon) are attributes.
        const isKey = language === "json" && /^\s*:/.test(line.slice(j));
        push(isKey ? "attribute" : "string", value);
        if (!closed && (quote.length === 3 || quote === "`"))
          open = { kind: "string", close: quote };
        i = j;
        continue;
      }
      if (language === "html") {
        const tag = /^<\/?[A-Za-z][\w-]*/.exec(rest);
        if (tag !== null) {
          push("punctuation", tag[0].startsWith("</") ? "</" : "<");
          push("tag", tag[0].replace(/^<\/?/, ""));
          i += tag[0].length;
          inTag = true;
          continue;
        }
        if (inTag && (rest.startsWith(">") || rest.startsWith("/>"))) {
          const end = rest.startsWith(">") ? ">" : "/>";
          push("punctuation", end);
          i += end.length;
          inTag = false;
          continue;
        }
        const attribute = inTag ? /^[A-Za-z_:][\w:.-]*/.exec(rest) : null;
        if (attribute !== null) {
          push("attribute", attribute[0]);
          i += attribute[0].length;
          continue;
        }
      }
      if (language === "css") {
        const property = /^[a-z-]+(?=\s*:)/.exec(rest);
        if (property !== null) {
          push("attribute", property[0]);
          i += property[0].length;
          continue;
        }
        const selector = /^[.#][A-Za-z_][\w-]*/.exec(rest);
        if (selector !== null) {
          push("tag", selector[0]);
          i += selector[0].length;
          continue;
        }
      }
      if (language === "shell") {
        const variable = /^\$(\{[^}]*\}|\w+|[#?@*$!0-9])/.exec(rest);
        if (variable !== null) {
          push("type", variable[0]);
          i += variable[0].length;
          continue;
        }
      }
      if (language === "python" || language === "java" || language === "typescript") {
        const decorator = /^@[A-Za-z_][\w.]*/.exec(rest);
        if (decorator !== null) {
          push("function", decorator[0]);
          i += decorator[0].length;
          continue;
        }
      }
      if (language === "c" || language === "cpp") {
        const directive = /^#\s*[a-z]+/.exec(rest);
        if (directive !== null && line.slice(0, i).trim() === "") {
          push("keyword", directive[0]);
          i += directive[0].length;
          continue;
        }
      }
      const number =
        /^(0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*(\.\d[\d_]*)?([eE][+-]?\d+)?)[a-zA-Z]*/.exec(rest);
      if (number !== null && !/[\w$]/.test(line[i - 1] ?? "")) {
        push("number", number[0]);
        i += number[0].length;
        continue;
      }
      const word = /^[A-Za-z_$][\w$]*/.exec(rest);
      if (word !== null) {
        const value = word[0];
        const after = line.slice(i + value.length);
        const kind: CodeTokenKind = keywords.has(caseless ? value.toLowerCase() : value)
          ? "keyword"
          : /^\s*\(/.test(after) && language !== "css"
            ? "function"
            : /^[A-Z][a-z0-9]\w*$/.test(value) && !["sql", "html", "css"].includes(language)
              ? "type"
              : "plain";
        push(kind, value);
        i += value.length;
        continue;
      }
      const character = line[i] ?? "";
      push(/[{}()[\];,.:=+\-*/%<>!&|^~?]/.test(character) ? "punctuation" : "plain", character);
      i += 1;
    }
    return tokens;
  });
}
