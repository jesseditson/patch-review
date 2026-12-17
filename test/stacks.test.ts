import assert from "node:assert/strict";
import { test } from "node:test";
import type { PullRequest } from "../src/github.ts";
import { groupIntoStacks } from "../src/stacks.ts";

const pr = (number: number, baseRef: string, headRef: string, more: Partial<PullRequest> = {}): PullRequest => ({
  id: `PR_${number}`,
  number,
  title: `#${number}`,
  url: "",
  repo: "o/r",
  author: "me",
  isMine: true,
  isDraft: false,
  isMerged: false,
  updatedAt: "2026-01-01T00:00:00Z",
  additions: 0,
  deletions: 0,
  fileCount: 0,
  viewedCount: 0,
  baseRef,
  headRef,
  headRepo: more.repo ?? "o/r",
  ...more,
});

const shape = (prs: PullRequest[]) =>
  groupIntoStacks(prs).map((s) => [s.root.number, ...s.dependents.map((d) => d.number)]);

test("puts pull requests under the one whose branch they are based on", () => {
  const prs = [pr(3, "b", "c"), pr(9, "main", "x"), pr(1, "main", "a"), pr(2, "a", "b")];
  assert.deepEqual(shape(prs), [[9], [1, 2, 3]]);
});

test("lists each branch of a stack after the pull request it builds on", () => {
  const prs = [pr(1, "main", "a"), pr(4, "a", "d"), pr(2, "a", "b"), pr(3, "b", "c")];
  assert.deepEqual(shape(prs), [[1, 2, 3, 4]]);
});

test("does not stack across repositories or on a fork's branch of the same name", () => {
  const prs = [
    pr(1, "main", "a"),
    pr(2, "a", "b", { repo: "o/other" }),
    pr(3, "main", "fork-branch", { headRepo: "someone/r" }),
    pr(4, "fork-branch", "d"),
  ];
  assert.deepEqual(shape(prs), [[1], [2], [3], [4]]);
});

test("starts a stack at a pull request whose base is not listed", () => {
  assert.deepEqual(shape([pr(2, "a", "b"), pr(3, "b", "c")]), [[2, 3]]);
});

test("keeps every pull request when branches form a cycle", () => {
  assert.deepEqual(shape([pr(1, "b", "a"), pr(2, "a", "b"), pr(3, "main", "c")]), [[3], [1, 2]]);
});
