import assert from "node:assert/strict";
import { test } from "node:test";
import type { Input } from "../src/add-patch.ts";
import { type FileDiff, parseDiff, splitHunk } from "../src/diff.ts";
import {
  type SessionRead,
  isViewed,
  restoreDecisions,
  reviewFiles,
  viewedHunkKeys,
} from "../src/review-session.ts";
import { anchorOf, formatLines, parseLines } from "../src/line-comment.ts";
import { suggestionFor } from "../src/suggestion.ts";
import { buildTree, treeOrder } from "../src/tree.ts";

const modified = (path: string, ...hunks: string[]) =>
  `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n${hunks.join("\n")}\n`;
const ONE = "@@ -1,3 +1,3 @@\n a\n-b\n+B\n c";
const TWO = "@@ -20,3 +20,3 @@ fn x() {\n d\n-e\n+E\n f";
const DOUBLE = "@@ -1,5 +1,5 @@\n a\n-b\n+B\n c\n-d\n+D\n e";

/** Feeds answers until they run out and returns the prompt left waiting. */
function play(files: FileDiff[], answers: (string | Input)[]) {
  const left: string[] = [];
  const undone: string[] = [];
  const shown: string[] = [];
  const printed: string[] = [];
  const session = reviewFiles(files, {
    fileHeader: (file) => void shown.push(file.path),
    hunk: (file, index) => void shown.push(`${file.path} ${index + 1}/${file.hunks.length}`),
    text: (line) => void printed.push(line),
    error: (line) => void printed.push(line),
    decided() {},
    left: (file) => void left.push(file.path),
    undone: (file) => void undone.push(file.path),
  });
  let step = session.next();
  for (const answer of answers) {
    step = session.next(typeof answer === "string" ? { kind: "line", text: answer } : answer);
  }
  return { read: step.value as SessionRead | undefined, done: step.done, left, undone, shown, printed };
}

const usesOf = (file: FileDiff) => file.hunks.map((h) => h.use);

test("parses the header forms GitHub sends", () => {
  const files = parseDiff(
    [
      "diff --git a/img.png b/img.png\nindex 1..2 100644\nBinary files a/img.png and b/img.png differ",
      "diff --git a/old name.ts b/new name.ts\nsimilarity index 100%\nrename from old name.ts\nrename to new name.ts",
      "diff --git a/empty b/empty\nnew file mode 100644\nindex 0000000..e69de29",
      "diff --git a/run.sh b/run.sh\nold mode 100644\nnew mode 100755",
      'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"\nindex 1..2 100644\n--- "a/caf\\303\\251.txt"\n+++ "b/caf\\303\\251.txt"\n@@ -1 +1 @@\n-a\n+b\n\\ No newline at end of file',
      "diff --git a/sql b/sql\nindex 1..2 100644\n--- a/sql\n+++ b/sql\n@@ -1,2 +1,2 @@\n--- a comment\n+++ b comment\n x",
    ].join("\n") + "\n",
  );
  assert.deepEqual(
    files.map((f) => [f.path, f.oldPath, f.kind, f.hunks.length]),
    [
      ["img.png", "img.png", "binary", 0],
      ["new name.ts", "old name.ts", "renamed", 0],
      ["empty", "empty", "added", 0],
      ["run.sh", "run.sh", "modified", 1],
      ["café.txt", "café.txt", "modified", 1],
      ["sql", "sql", "modified", 1],
    ],
  );
});

test("the tree joins lone directories and lists directories before files", () => {
  const files = ["z.ts", "a/b/c/two.ts", "a/b/c/one.ts", "src/x.ts", "src/lib/y.ts"].map((path) => ({ path }));
  const tree = buildTree(files);
  assert.deepEqual(tree.dirs.map((d) => d.name), ["a/b/c", "src"]);
  assert.deepEqual(
    treeOrder(tree).map((f) => f.path),
    ["a/b/c/one.ts", "a/b/c/two.ts", "src/lib/y.ts", "src/x.ts", "z.ts"],
  );
});

test("going back to a file asks about its unresolved hunks only", () => {
  const THREE = "@@ -40,3 +40,3 @@\n g\n-h\n+H\n i";
  const FOUR = "@@ -60,3 +60,3 @@\n j\n-k\n+K\n l";
  const back = { kind: "jump", path: "a" } as const;
  const passed = ["y", "n", "", "y", "n", "", "y"];
  const files = () => parseDiff(modified("a", ONE, TWO, THREE, FOUR) + modified("b", ONE));
  const position = (answers: (string | Input)[]) => {
    const { read } = play(files(), [...passed, ...answers]);
    return read?.kind === "command" ? read.prompt.slice(0, 5) : read?.kind;
  };
  assert.equal(position([]), "done");
  assert.equal(position([back]), "(2/4)");
  assert.equal(position([back, "y"]), "(4/4)");
  assert.equal(position([back, "n", "", back]), "(2/4)");

  const resolved = files();
  const { read } = play(resolved, [...passed, back, "y", "n", "60", { kind: "commented" }]);
  assert.equal(read?.kind, "done");
  assert.deepEqual(resolved.map(isViewed), [true, true]);
});

test("declining a hunk without a comment leaves its file unviewed", () => {
  const files = parseDiff(modified("a", ONE, TWO) + modified("b", ONE));
  const { read, left } = play(files, ["y", "n", "", "y"]);
  assert.equal(read?.kind, "done");
  assert.deepEqual(left, ["a", "b"]);
  assert.deepEqual(files.map(isViewed), [false, true]);
});

test("commenting on a hunk's lines marks it viewed", () => {
  const files = parseDiff(modified("a", ONE, TWO));
  const { read } = play(files, ["y", "n", "99", "20-21"]);
  assert(read?.kind === "comment");
  assert.equal(read.prompt, "Comment on lines 20-21: ");
  assert.deepEqual(read.lines, { from: 0, to: 2 });
  assert.equal(isViewed(files[0]!), false);

  const again = parseDiff(modified("a", ONE));
  play(again, ["n", "1", { kind: "commented" }]);
  assert.equal(isViewed(again[0]!), true);
});

test("cancelling a comment decides nothing", () => {
  const files = parseDiff(modified("a", ONE));
  for (const answers of [["n"], ["n", "1"]]) {
    const { read } = play(files, [...answers, { kind: "cancelled" }]);
    assert.equal(read?.kind, "command");
    assert.equal(files[0]!.hunks[0]!.use, "undecided");
  }
});

test("a file with no lines to pick takes a comment as a whole", () => {
  const files = parseDiff("diff --git a/i.png b/i.png\nindex 1..2 100644\nBinary files a/i.png and b/i.png differ\n");
  const { read } = play(files, ["n"]);
  assert(read?.kind === "comment");
  assert.equal(read.lines, undefined);
  play(files, ["n", { kind: "commented" }]);
  assert.equal(isViewed(files[0]!), true);
});

test("line ranges read back as written and anchor to the right side", () => {
  const hunk = parseDiff(modified("a", "@@ -10,4 +20,4 @@\n a\n-b\n-c\n+B\n+C\n d\n\\ No newline at end of file"))[0]!
    .hunks[0]!;
  const cases: [string, object][] = [
    ["20", { line: 20, side: "RIGHT" }],
    ["-11", { line: 11, side: "LEFT" }],
    ["-11--12", { start_line: 11, start_side: "LEFT", line: 12, side: "LEFT" }],
    ["-12-21", { start_line: 12, start_side: "LEFT", line: 21, side: "RIGHT" }],
    ["20--11", { start_line: 10, start_side: "LEFT", line: 11, side: "LEFT" }],
    ["20-23", { start_line: 20, start_side: "RIGHT", line: 23, side: "RIGHT" }],
  ];
  for (const [text, anchor] of cases) {
    const lines = parseLines(hunk, text);
    assert(typeof lines === "object", `${text}: ${lines}`);
    assert.equal(formatLines(hunk, lines), text);
    assert.deepEqual(anchorOf(hunk, lines), anchor);
  }
  assert.deepEqual(parseLines(hunk, "23 - 20"), parseLines(hunk, "20-23"));
  assert.equal(parseLines(hunk, "24"), "Line 24 is not in this hunk.");
  assert.equal(typeof parseLines(hunk, "x"), "string");
});

test("viewed files are skipped, and jumping to one holds it open", () => {
  const files = parseDiff(modified("a", ONE, TWO) + modified("b", ONE));
  restoreDecisions(files[0]!, "VIEWED", []);
  const { read } = play(files, [{ kind: "jump", path: "a" }, "J", "K"]);
  assert(read?.kind === "command");
  assert.equal(read.prompt, "(1/2) Mark this hunk viewed (was: y) [y,n,q,a,d,K,J,g,/,e,p,P,?]? ");
  assert.equal(play(files, [{ kind: "jump", path: "a" }, "n", ""]).left.at(-1), "a");
  assert.equal(isViewed(files[0]!), false);
});

test("undo steps back through a file's decisions", () => {
  const files = parseDiff(modified("a", ONE, TWO, DOUBLE));
  const once = play(files, ["y", "n", "", "u"]);
  assert.deepEqual(usesOf(files[0]!), ["use", "undecided", "undecided"]);
  assert.deepEqual(once.shown, ["a", "a 1/3", "a 2/3", "a 3/3", "a 2/3"]);
  assert.deepEqual(once.undone, ["a"]);
  assert.deepEqual(once.left, []);

  const again = parseDiff(modified("a", ONE, TWO));
  const { read } = play(again, ["y", "u"]);
  assert(read?.kind === "command");
  assert.equal(read.prompt, "(1/2) Mark this hunk viewed [y,n,q,a,d,K,J,g,/,e,p,P,?]? ");
  assert.deepEqual(usesOf(again[0]!), ["undecided", "undecided"]);
});

test("undo returns to the previous file, which is then asked about again", () => {
  const files = parseDiff(modified("a", ONE, TWO) + modified("b", ONE) + modified("c", ONE));
  const { left, undone, shown } = play(files, ["y", "y", "y", "u", "u"]);
  assert.deepEqual(files.map(usesOf), [["use", "undecided"], ["undecided"], ["undecided"]]);
  assert.deepEqual(undone, ["b", "a"]);
  assert.deepEqual(left, ["a", "b", "c", "b"]);
  assert.deepEqual(shown.slice(-4), ["b", "b 1/1", "a", "a 2/2"]);

  const elsewhere = [{ kind: "jump", path: "c" }, "y"] as const;
  assert.equal(play(files, [...elsewhere]).shown.at(-1), "a 2/2");
  const round = parseDiff(modified("a", ONE) + modified("b", ONE));
  assert.equal(play(round, ["y", "u", { kind: "jump", path: "b" }, "y"]).shown.at(-1), "a 1/1");
});

test("undo takes back everything a or d decided, and nothing else", () => {
  for (const command of ["a", "d"]) {
    const files = parseDiff(modified("a", ONE, TWO, DOUBLE) + modified("b", ONE));
    const { shown } = play(files, ["J", "J", "y", command, "u"]);
    assert.deepEqual(usesOf(files[0]!), ["undecided", "undecided", "use"]);
    assert.equal(shown.at(-1), "a 1/3");
  }
});

test("undo follows a hunk into the parts it was split into", () => {
  const files = parseDiff(modified("a", DOUBLE, TWO) + modified("b", ONE));
  play(files, ["s", "y", "y", "u"]);
  assert.deepEqual(usesOf(files[0]!), ["use", "undecided", "undecided"]);

  const later = parseDiff(modified("a", TWO, DOUBLE) + modified("b", ONE));
  play(later, ["y", "s", "y", "u", "u"]);
  assert.deepEqual(usesOf(later[0]!), ["undecided", "undecided", "undecided"]);

  const decided = parseDiff(modified("a", DOUBLE) + modified("b", ONE));
  const { shown, undone } = play(decided, ["y", { kind: "jump", path: "a" }, "s", "y", "u", "u"]);
  assert.deepEqual(usesOf(decided[0]!), ["undecided", "undecided"]);
  assert.deepEqual(undone, ["a", "a"]);
  assert.equal(shown.at(-1), "a 1/2");
});

test("undo works once every file has been gone through", () => {
  const files = parseDiff(modified("a", ONE) + modified("b", ONE, TWO));
  const finished = play(files, ["y", "a"]).read;
  assert.deepEqual(finished, { kind: "done", canUndo: true });

  const again = parseDiff(modified("a", ONE) + modified("b", ONE, TWO));
  const { read, shown } = play(again, ["y", "a", "u"]);
  assert.equal(read?.kind, "command");
  assert.deepEqual(again.map(usesOf), [["use"], ["undecided", "undecided"]]);
  assert.equal(shown.at(-1), "b 1/2");
});

test("undo with nothing to take back says so", () => {
  const files = parseDiff(modified("a", ONE));
  const { read, printed } = play(files, ["u"]);
  assert.equal(read?.kind, "command");
  assert.deepEqual(printed, ["No decision to undo"]);

  restoreDecisions(files[0]!, "VIEWED", []);
  const finished = play(files, ["u"]);
  assert.deepEqual(finished.read, { kind: "done", canUndo: false });
  assert.deepEqual(finished.printed, ["No decision to undo"]);
});

test("undo is offered only when there is a decision to take back", () => {
  const files = () => parseDiff(modified("a", ONE, TWO));
  const offer = (answers: string[]) => {
    const { read, printed } = play(files(), [...answers, "?"]);
    assert(read?.kind === "command");
    return [read.prompt.includes(",u,"), printed.some((line) => line.startsWith("u - "))];
  };
  assert.deepEqual(offer([]), [false, false]);
  assert.deepEqual(offer(["y"]), [true, true]);
});

test("undoing a comment or suggestion says it is still on GitHub", () => {
  const commented = parseDiff(modified("a", ONE, TWO));
  assert.deepEqual(play(commented, ["n", "1", { kind: "commented" }, "u"]).printed, [
    "Your comment is still on GitHub.",
  ]);
  assert.deepEqual(usesOf(commented[0]!), ["undecided", "undecided"]);
  const suggested = parseDiff(modified("a", ONE, TWO));
  assert.deepEqual(play(suggested, ["e", { kind: "edited", applied: true }, "u"]).printed, [
    "Your suggestion is still on GitHub.",
  ]);
  assert.deepEqual(usesOf(suggested[0]!), ["undecided", "undecided"]);
});

test("undo returns a hunk that was decided twice to its first decision", () => {
  const files = parseDiff(modified("a", ONE, TWO));
  const { read } = play(files, ["y", "K", "n", "", "u"]);
  assert(read?.kind === "command");
  assert.match(read.prompt, /^\(1\/2\) .*\(was: y\)/);
  assert.deepEqual(usesOf(files[0]!), ["use", "undecided"]);
});

test("undo passes over decisions that going back to a file already reopened", () => {
  const files = parseDiff(modified("a", ONE) + modified("b", ONE) + modified("c", ONE));
  const { shown } = play(files, ["y", "n", "", { kind: "jump", path: "b" }, "u"]);
  assert.deepEqual(files.map(usesOf), [["undecided"], ["undecided"], ["undecided"]]);
  assert.equal(shown.at(-1), "a 1/1");
});

test("undo reopens a file that has no hunks", () => {
  const files = parseDiff(
    "diff --git a/i.png b/i.png\nindex 1..2 100644\nBinary files a/i.png and b/i.png differ\n" + modified("b", ONE),
  );
  const { read } = play(files, ["y", "u"]);
  assert(read?.kind === "command");
  assert.equal(read.prompt, "(1/1) Mark binary file viewed [y,n,q,a,d,?]? ");
  assert.equal(files[0]!.headUse, "undecided");
});

test("quitting ends the review", () => {
  assert.equal(play(parseDiff(modified("a", ONE) + modified("b", ONE)), ["q"]).done, true);
});

test("accepted hunks survive a push that moves them and adds another", () => {
  const [before] = parseDiff(modified("a", ONE, TWO));
  before!.hunks[1]!.use = "use";
  const moved = TWO.replace("-20,3 +20,3", "-40,3 +44,3");
  const [after] = parseDiff(modified("a", ONE, moved));
  restoreDecisions(after!, "DISMISSED", viewedHunkKeys(before!));
  assert.deepEqual(after!.hunks.map((h) => h.use), ["undecided", "use"]);
});

test("an accepted half of a split hunk is restored as a split", () => {
  const [before] = parseDiff(modified("a", DOUBLE));
  before!.hunks = splitHunk(before!.hunks[0]!);
  before!.hunks[0]!.use = "use";
  const [after] = parseDiff(modified("a", DOUBLE));
  restoreDecisions(after!, "UNVIEWED", viewedHunkKeys(before!));
  assert.deepEqual(after!.hunks.map((h) => h.use), ["use", "undecided"]);
});

test("unticking a file on GitHub brings all of it back", () => {
  const [file] = parseDiff(modified("a", ONE));
  file!.hunks[0]!.use = "use";
  const keys = viewedHunkKeys(file!);
  restoreDecisions(file!, "UNVIEWED", keys);
  assert.equal(isViewed(file!), false);
});

test("suggestions cover only the edited lines", () => {
  const hunk = parseDiff(modified("a", DOUBLE))[0]!.hunks[0]!;
  assert.equal(suggestionFor(hunk, "a\nB\nc\nD\ne"), null);
  assert.deepEqual(suggestionFor(hunk, "a\nB\nc!\nD\ne"), {
    anchor: { line: 3, side: "RIGHT" },
    body: "```suggestion\nc!\n```",
  });
  assert.deepEqual(suggestionFor(hunk, "new\na\nB\nc\nD\ne"), {
    anchor: { line: 1, side: "RIGHT" },
    body: "```suggestion\nnew\na\n```",
  });
  assert.deepEqual(suggestionFor(hunk, "a\nB\nc\nD\ne\n```"), {
    anchor: { line: 5, side: "RIGHT" },
    body: "````suggestion\ne\n```\n````",
  });
  assert.deepEqual(suggestionFor(hunk, "a\nB\ne"), {
    anchor: { start_line: 3, start_side: "RIGHT", line: 4, side: "RIGHT" },
    body: "```suggestion\n```",
  });
});
