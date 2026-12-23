import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type CommentPage,
  type IssueComment,
  type OpinionatedReview,
  REVIEW_BODY,
  approvalComment,
  findPriorVerdict,
  nextApproval,
} from "../src/approval.ts";

const HEAD = { oid: "a".repeat(40), committedDate: "2026-02-01T00:00:00Z" };
const OLD = "b".repeat(40);
const BEFORE = "2026-01-01T00:00:00Z";
const AFTER = "2026-03-01T00:00:00Z";

const comment = (id: string, body: string, more: Partial<IssueComment> = {}): IssueComment => ({
  id,
  url: `https://github.com/o/r/pull/1#${id}`,
  body,
  createdAt: AFTER,
  viewerDidAuthor: true,
  ...more,
});

const review = (state: OpinionatedReview["state"], oid: string, viewerDidAuthor = true): OpinionatedReview => ({
  state,
  url: `https://github.com/o/r/pull/1#${state}`,
  viewerDidAuthor,
  commit: { oid },
});

/** Looks through `pages`, given oldest first, and counts the ones fetched after the newest. */
async function find(pages: IssueComment[][], reviews: OpinionatedReview[] = [], head: Parameters<typeof findPriorVerdict>[0] = HEAD) {
  let fetched = 0;
  const page = (i: number): CommentPage => ({
    pageInfo: { hasPreviousPage: i > 0, startCursor: pages[i]?.length ? String(i) : null },
    nodes: pages[i] ?? [],
  });
  const prior = await findPriorVerdict(head, reviews, page(pages.length - 1), async (cursor) => {
    fetched++;
    return page(Number(cursor) - 1);
  });
  return { ...prior, fetched };
}

/** What approving would do, as its kind and the comment it would edit or keep. */
async function next(canReview: boolean, ...args: Parameters<typeof find>) {
  const action = nextApproval(await find(...args), canReview);
  if (action.kind === "keep") return `keep ${action.approval.url.split("#")[1]}`;
  return action.kind === "update" ? `update ${action.id}` : action.kind;
}

test("the approval text is one line naming the app", () => {
  for (const text of [REVIEW_BODY, approvalComment(HEAD.oid)]) assert.match(text, /^Approved with Patch Review.*\.$/);
});

test("posts a comment when nobody but others approved", async () => {
  const others = [
    comment("c1", "Approved.", { viewerDidAuthor: false }),
    comment("c2", approvalComment(HEAD.oid), { viewerDidAuthor: false }),
  ];
  assert.equal(await next(false, [others], [review("APPROVED", HEAD.oid, false)]), "comment");
  assert.equal(await next(false, [[]]), "comment");
});

test("does not take the viewer's other comments for an approval", async () => {
  const chatter = ["Approved. But rename x first.", "Not Approved.", `> ${approvalComment(HEAD.oid)}\n\nWhy?`, "approved"];
  assert.equal(await next(false, [chatter.map((body, i) => comment(`c${i}`, body))]), "comment");
});

test("keeps an approval comment for the commit being reviewed", async () => {
  assert.equal(await next(false, [[comment("c1", approvalComment(HEAD.oid)), comment("c2", "Thanks")]]), "keep c1");
  assert.equal(await next(false, [[comment("c1", `${approvalComment(HEAD.oid)}\r\n`)]]), "keep c1");
});

test("updates an approval comment for another commit", async () => {
  assert.equal(await next(false, [[comment("c1", approvalComment(OLD))]]), "update c1");
});

test("keeps an earlier version's comment unless the commit was made after it", async () => {
  assert.equal(await next(false, [[comment("c1", "Approved.")]]), "keep c1");
  assert.equal(await next(false, [[comment("c1", "Approved.", { createdAt: BEFORE })]]), "update c1");
  assert.equal(
    await next(false, [[comment("c1", "Approved.", { createdAt: BEFORE })]], [], { ...HEAD, committedDate: null }),
    "keep c1",
  );
});

test("goes by the newest of several approval comments", async () => {
  const comments = [comment("c1", "Approved.", { createdAt: BEFORE }), comment("c2", "Approved."), comment("c3", "Approved.")];
  assert.equal(await next(false, [comments]), "keep c3");
});

test("pages back through a long thread, only as far as the approval", async () => {
  const chatter = Array.from({ length: 100 }, (_, i) => comment(`x${i}`, "Rebased."));
  const thread = [chatter, [comment("c1", approvalComment(HEAD.oid)), ...chatter], chatter, chatter];
  const { approval, fetched } = await find(thread);
  assert.equal(approval?.url.split("#")[1], "c1");
  assert.equal(fetched, 2);
  assert.equal((await find([chatter, chatter, chatter])).fetched, 2);
});

test("keeps an approving review of the commit being reviewed", async () => {
  for (const canReview of [true, false]) {
    assert.equal(await next(canReview, [[]], [review("APPROVED", HEAD.oid)]), "keep APPROVED");
  }
});

test("reviews again when the viewer's review is of another commit or no longer approves", async () => {
  for (const canReview of [true, false]) {
    assert.equal(await next(canReview, [[]], [review("APPROVED", OLD)]), "review");
    assert.equal(await next(canReview, [[]], [review("CHANGES_REQUESTED", HEAD.oid)]), "review");
    assert.equal(await next(canReview, [[comment("c1", "Approved.")]], [review("DISMISSED", HEAD.oid)]), "review");
  }
});

test("offers a review over an approval comment once the viewer may review", async () => {
  assert.equal(await next(true, [[comment("c1", approvalComment(HEAD.oid))]]), "review");
});
