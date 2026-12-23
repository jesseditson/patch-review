import type { Token as PrismToken, TokenStream } from "prismjs";
import Prism from "./prism.ts";
import "prismjs/components/prism-markup.js";
import "prismjs/components/prism-css.js";
import "prismjs/components/prism-css-extras.js";
import "prismjs/components/prism-clike.js";
import "prismjs/components/prism-javascript.js";
import "prismjs/components/prism-jsx.js";
import "prismjs/components/prism-typescript.js";
import "prismjs/components/prism-tsx.js";
import "prismjs/components/prism-bash.js";
import "prismjs/components/prism-c.js";
import "prismjs/components/prism-cpp.js";
import "prismjs/components/prism-csharp.js";
import "prismjs/components/prism-dart.js";
import "prismjs/components/prism-docker.js";
import "prismjs/components/prism-elixir.js";
import "prismjs/components/prism-go.js";
import "prismjs/components/prism-graphql.js";
import "prismjs/components/prism-hcl.js";
import "prismjs/components/prism-ini.js";
import "prismjs/components/prism-java.js";
import "prismjs/components/prism-json.js";
import "prismjs/components/prism-kotlin.js";
import "prismjs/components/prism-less.js";
import "prismjs/components/prism-lua.js";
import "prismjs/components/prism-makefile.js";
import "prismjs/components/prism-yaml.js";
import "prismjs/components/prism-markdown.js";
import "prismjs/components/prism-objectivec.js";
import "prismjs/components/prism-php.js";
import "prismjs/components/prism-protobuf.js";
import "prismjs/components/prism-python.js";
import "prismjs/components/prism-ruby.js";
import "prismjs/components/prism-rust.js";
import "prismjs/components/prism-scala.js";
import "prismjs/components/prism-scss.js";
import "prismjs/components/prism-sql.js";
import "prismjs/components/prism-swift.js";
import "prismjs/components/prism-toml.js";
import "prismjs/components/prism-zig.js";
import type { FileDiff, Hunk } from "./diff.ts";
import { languageOf } from "./languages.ts";

/** Each has a color in style.css, as `--syn-<kind>`. */
export type SyntaxKind = "comment" | "keyword" | "string" | "number" | "function" | "type" | "property" | "tag";

export interface Token {
  text: string;
  /** Unset for text in the ordinary color. */
  kind?: SyntaxKind;
}

const MAX_CHARS = 50_000;
const MAX_LINE_CHARS = 2_000;

// Bounds how far a Sass selector looks for its brace, which a long map of values has none of.
const sassSelector = Prism.languages["scss"]!["selector"] as { pattern: RegExp };
sassSelector.pattern = new RegExp(sassSelector.pattern.source.replace(")+(?=", "){1,300}(?="));

/** Prism's token names. One that is missing takes the color of the token around it. */
const KINDS = new Map<string, SyntaxKind | "plain">(
  Object.entries({
    comment: "comment prolog doctype cdata shebang hashbang",
    keyword: "keyword rule important directive directive-hash control-flow module title null nil",
    string: "string char attr-value template-string triple-quoted-string regex url heredoc-string code code-snippet",
    number: "number boolean symbol atom unit color hexcode version",
    function: "function function-definition function-variable decorator annotation attribute macro",
    type: "class-name builtin namespace type-definition maybe-class-name",
    property: "property attr-name key variable assign-left",
    tag: "tag selector section",
    plain: "interpolation expression parameter atrule script style language-javascript language-css",
  }).flatMap(([kind, names]) => names.split(" ").map((name) => [name, kind as SyntaxKind | "plain"] as const)),
);

const HAS_BLOCK_COMMENTS = new Set(
  "c cpp csharp css dart go java jsx kotlin less objectivec php protobuf rust scala scss swift tsx typescript".split(" "),
);

function kindOf(token: PrismToken): SyntaxKind | "plain" | undefined {
  const names = [token.type, ...(token.alias ? [token.alias].flat() : [])];
  return names.map((name) => KINDS.get(name)).find((kind) => kind !== undefined);
}

function place(stream: TokenStream, kind: SyntaxKind | "plain", lines: Token[][]): void {
  if (Array.isArray(stream)) {
    for (const part of stream) place(part, kind, lines);
  } else if (typeof stream !== "string") {
    place(stream.content, kindOf(stream) ?? kind, lines);
  } else {
    for (const [i, text] of stream.split("\n").entries()) {
      if (i > 0) lines.push([]);
      if (!text) continue;
      const line = lines.at(-1)!;
      const last = line.at(-1);
      const shown = kind === "plain" || !text.trim() ? undefined : kind;
      if (last && last.kind === shown) last.text += text;
      else line.push(shown ? { text, kind: shown } : { text });
    }
  }
}

/** Whether the lines begin partway through a block comment that starts each of its lines with `*`. */
function startsInsideComment(lines: string[]): boolean {
  const code = lines.findIndex((line) => !/^\s*\*(?:[\s/]|$)/.test(line));
  const starred = code < 0 ? lines : lines.slice(0, code);
  return starred.length > 0 && (code < 0 || starred.some((line) => /\*\/\s*$/.test(line)));
}

/** Tokens for each of the lines, which are read as one piece of code. */
export function tokenizeLines(lines: string[], language: string): Token[][] {
  const opener = HAS_BLOCK_COMMENTS.has(language) && startsInsideComment(lines) ? ["/*"] : [];
  const placed: Token[][] = [[]];
  place(Prism.tokenize([...opener, ...lines].join("\n"), Prism.languages[language]!), "plain", placed);
  return placed.slice(opener.length);
}

/**
 * Tokens for each line of the hunk without its marker, or null for a hunk to show as plain text.
 * The old and new sides are read apart, and context lines take their colors from the new one.
 */
export function highlightHunk(file: Pick<FileDiff, "path" | "oldPath">, hunk: Pick<Hunk, "lines">): Token[][] | null {
  const chars = hunk.lines.reduce((sum, line) => sum + line.length, 0);
  if (chars > MAX_CHARS || hunk.lines.some((line) => line.length > MAX_LINE_CHARS)) return null;
  const result: Token[][] = hunk.lines.map((line) => (line.length > 1 ? [{ text: line.slice(1) }] : []));
  let highlighted = false;
  for (const { path, marker } of [
    { path: file.oldPath, marker: "-" },
    { path: file.path, marker: "+" },
  ]) {
    const language = languageOf(path);
    if (!language) continue;
    highlighted = true;
    const indexes = [...hunk.lines.keys()].filter((i) => [" ", marker].includes(hunk.lines[i]![0]!));
    const tokens = tokenizeLines(indexes.map((i) => hunk.lines[i]!.slice(1)), language);
    for (const [n, i] of indexes.entries()) result[i] = tokens[n]!;
  }
  return highlighted ? result : null;
}
