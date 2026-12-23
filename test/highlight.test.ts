import assert from "node:assert/strict";
import { test } from "node:test";
import { highlightHunk, tokenizeLines } from "../src/highlight.ts";
import { languageOf } from "../src/languages.ts";

/** Each line's tokens as `kind:text`, or the text alone where it has the ordinary color. */
function highlighted(path: string, lines: string[], oldPath = path) {
  return highlightHunk({ path, oldPath }, { lines })?.map((line) =>
    line.map(({ text, kind }) => (kind ? `${kind}:${text}` : text)),
  );
}

test("picks the language from the file name", () => {
  const languages = {
    "src/main.ts": "typescript",
    "src/types.d.ts": "typescript",
    "App.TSX": "tsx",
    "lib/index.mjs": "jsx",
    "include/a.h": "cpp",
    "Dockerfile": "docker",
    "deploy/Dockerfile.prod": "docker",
    "api.dockerfile": "docker",
    "Cargo.lock": "toml",
    "home/.zshrc": "bash",
    "Gemfile": "ruby",
    "icon.svg": "markup",
  };
  for (const [path, language] of Object.entries(languages)) assert.equal(languageOf(path), language, path);
  for (const path of ["LICENSE", "yarn.lock", "notes.txt", "ts", "go", "a.ts/readme", ".ts"]) {
    assert.equal(languageOf(path), undefined, path);
  }
});

test("has a grammar for every language it can pick", () => {
  const paths = "a.sh a.c a.h a.cs a.css a.dart dockerfile a.ex a.go a.graphql a.tf a.ini a.java a.json a.js a.kt a.less a.lua makefile a.md a.html a.m a.php a.proto a.py a.rb a.rs a.scala a.scss a.sql a.swift a.toml a.tsx a.ts a.yml a.zig";
  for (const path of paths.split(" ")) assert.ok(highlighted(path, ["+x"]), path);
});

test("reads the old and new sides apart", () => {
  assert.deepEqual(highlighted("a.ts", [" let a = 1;", "-/* gone", "-let b = `", "+let b = 'x';", " let c = 2;"]), [
    ["keyword:let", " a = ", "number:1", ";"],
    ["comment:/* gone"],
    ["comment:let b = `"],
    ["keyword:let", " b = ", "string:'x'", ";"],
    ["keyword:let", " c = ", "number:2", ";"],
  ]);
});

test("reads each side of a renamed file in its own language", () => {
  assert.deepEqual(highlighted("a.py", ["-// one", "+# two"], "a.js"), [["comment:// one"], ["comment:# two"]]);
  assert.deepEqual(highlighted("a.py", ["-# one", "+# two"], "a.txt"), [["# one"], ["comment:# two"]]);
});

test("carries strings and comments over lines", () => {
  assert.deepEqual(highlighted("a.py", ['+"""one', "+", "+two", '+"""', "+x = 1"]), [
    ['string:"""one'],
    [],
    ["string:two"],
    ['string:"""'],
    ["x = ", "number:1"],
  ]);
  assert.deepEqual(tokenizeLines(["`a ${b}", "c`"], "typescript"), [
    [{ text: "`a ", kind: "string" }, { text: "${b}" }],
    [{ text: "c`", kind: "string" }],
  ]);
});

test("recognizes a hunk that starts inside a block comment", () => {
  assert.deepEqual(highlighted("a.ts", ["  * Don't", "  */", " f();"]), [
    ["comment: * Don't"],
    ["comment: */"],
    ["function:f", "();"],
  ]);
  assert.deepEqual(highlighted("a.css", [" * {", "+  top: 0;", " }"])![0], ["tag:*", " {"]);
});

test("keeps every line's text", () => {
  const lines = [" \tif (a < b) {\r", "-", "+  <p>Don't</p>", " ", "+a\u2028b", "\\ No newline at end of file"];
  for (const path of ["a.ts", "a.tsx", "a.md", "a.html", "a.sh", "a.yml"]) {
    const tokens = highlightHunk({ path, oldPath: path }, { lines })!;
    assert.deepEqual(
      tokens.map((line) => line.map((token) => token.text).join("")),
      lines.map((line) => line.slice(1)),
      path,
    );
  }
});

test("leaves unknown languages and very large hunks plain", () => {
  assert.equal(highlighted("LICENSE", ["+a"]), undefined);
  assert.equal(highlighted("a.ts", Array(5000).fill("+const a = 1;")), undefined);
  assert.equal(highlighted("a.js", [`+${"a;".repeat(2000)}`]), undefined);
});

test("reads a long Sass map quickly", () => {
  const lines = Array.from({ length: 1500 }, (_, i) => `+  "icon-${i}": "\\f${i}",`);
  const start = performance.now();
  assert.ok(highlighted("a.scss", lines));
  assert.ok(performance.now() - start < 1500);
});
