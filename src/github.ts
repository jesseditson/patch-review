import { invoke } from "@tauri-apps/api/core";
import {
  type Approval,
  type CommentPage,
  type OpinionatedReview,
  type PriorVerdict,
  REVIEW_BODY,
  approvalComment,
  findPriorVerdict,
  nextApproval,
} from "./approval.ts";
import type { Anchor } from "./line-comment.ts";

export type ViewedState = "VIEWED" | "UNVIEWED" | "DISMISSED";

export interface PullRequest {
  id: string;
  number: number;
  title: string;
  url: string;
  repo: string;
  author: string;
  isMine: boolean;
  isDraft: boolean;
  isMerged: boolean;
  updatedAt: string;
  additions: number;
  deletions: number;
  fileCount: number;
  viewedCount: number;
  baseRef: string;
  headRef: string;
  headRepo: string | null;
}

export interface PullRequestPage {
  prs: PullRequest[];
  total: number;
  cursor: string | null;
}

interface FilePage {
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: { path: string; viewerViewedState: ViewedState }[];
}

interface SearchPage<T> {
  issueCount: number;
  pageInfo: { hasNextPage: boolean; endCursor: string | null };
  nodes: (T | null)[];
}

interface PrNode {
  id: string;
  number: number;
  title: string;
  url: string;
  isDraft: boolean;
  merged: boolean;
  updatedAt: string;
  mergedAt: string | null;
  additions: number;
  deletions: number;
  changedFiles: number;
  viewerDidAuthor: boolean;
  author: { login: string } | null;
  repository: { nameWithOwner: string };
  baseRefName: string;
  headRefName: string;
  headRepository: { nameWithOwner: string } | null;
  files?: FilePage | null;
}

const MINE = "(author:@me OR assignee:@me)";
const PR_FIELDS = `
  id number title url isDraft merged updatedAt mergedAt additions deletions changedFiles
  viewerDidAuthor author { login } repository { nameWithOwner }
  baseRefName headRefName headRepository { nameWithOwner }`;
const FILE_PAGE = "pageInfo { hasNextPage endCursor } nodes { path viewerViewedState }";

const graphql = <T>(query: string, variables: Record<string, unknown> = {}) =>
  invoke<T>("graphql", { query, variables });

async function remainingFiles(id: string, first: FilePage): Promise<FilePage["nodes"]> {
  const files = [...first.nodes];
  let { pageInfo } = first;
  while (pageInfo.hasNextPage) {
    const { node } = await graphql<{ node: { files: FilePage } }>(
      `query($id: ID!, $after: String) {
        node(id: $id) { ... on PullRequest { files(first: 100, after: $after) { ${FILE_PAGE} } } }
      }`,
      { id, after: pageInfo.endCursor },
    );
    files.push(...node.files.nodes);
    pageInfo = node.files.pageInfo;
  }
  return files;
}

async function toPullRequest(node: PrNode): Promise<PullRequest> {
  const files = node.files ? await remainingFiles(node.id, node.files) : [];
  return {
    id: node.id,
    number: node.number,
    title: node.title,
    url: node.url,
    repo: node.repository.nameWithOwner,
    author: node.author?.login ?? "ghost",
    isMine: node.viewerDidAuthor,
    isDraft: node.isDraft,
    isMerged: node.merged,
    updatedAt: node.mergedAt ?? node.updatedAt,
    additions: node.additions,
    deletions: node.deletions,
    fileCount: node.changedFiles,
    viewedCount: files.filter((f) => f.viewerViewedState === "VIEWED").length,
    baseRef: node.baseRefName,
    headRef: node.headRefName,
    headRepo: node.headRepository?.nameWithOwner ?? null,
  };
}

async function search(q: string, fields: string, first: number, after: string | null) {
  const { search: page } = await graphql<{ search: SearchPage<PrNode> }>(
    `query($q: String!, $first: Int!, $after: String) {
      search(type: ISSUE_ADVANCED, query: $q, first: $first, after: $after) {
        issueCount pageInfo { hasNextPage endCursor }
        nodes { ... on PullRequest { ${fields} } }
      }
    }`,
    { q, first, after },
  );
  const nodes = page.nodes.filter((n) => n !== null);
  return {
    prs: await Promise.all(nodes.map(toPullRequest)),
    total: page.issueCount,
    cursor: page.pageInfo.hasNextPage ? page.pageInfo.endCursor : null,
  };
}

const writes = new Set<Promise<unknown>>();
/** The newest write for each file, which the next one waits for so that GitHub ends on it. */
const lastWrites = new Map<string, Promise<unknown>>();

export const viewedWrites = () => Promise.allSettled(writes);

/** Waits for files just marked viewed to reach GitHub, so the counts include them. */
export async function fetchOpen(): Promise<PullRequest[]> {
  await viewedWrites();
  const prs: PullRequest[] = [];
  let cursor: string | null = null;
  do {
    const page: PullRequestPage = await search(
      `is:pr is:open archived:false ${MINE} sort:updated-desc`,
      `${PR_FIELDS} files(first: 100) { ${FILE_PAGE} }`,
      50,
      cursor,
    );
    prs.push(...page.prs);
    cursor = page.cursor;
  } while (cursor);
  return prs;
}

export function fetchMerged(repos: string[], after: string | null): Promise<PullRequestPage> {
  const inRepos = repos.length ? `(${repos.map((repo) => `repo:${repo}`).join(" OR ")})` : "";
  return search(`is:pr is:merged ${MINE} ${inRepos} sort:updated-desc`, PR_FIELDS, 30, after);
}

/** The repositories of the last hundred merged pull requests. */
export async function fetchMergedRepos(): Promise<string[]> {
  const { search: page } = await graphql<{ search: SearchPage<Pick<PrNode, "repository">> }>(
    `query($q: String!) {
      search(type: ISSUE_ADVANCED, query: $q, first: 100) {
        nodes { ... on PullRequest { repository { nameWithOwner } } }
      }
    }`,
    { q: `is:pr is:merged ${MINE} sort:updated-desc` },
  );
  return [...new Set(page.nodes.filter((n) => n !== null).map((n) => n.repository.nameWithOwner))];
}

export interface ReviewData {
  head: string;
  diff: string;
  viewed: Map<string, ViewedState>;
}

export async function fetchReview(pr: PullRequest): Promise<ReviewData> {
  const { node } = await graphql<{
    node: { baseRefOid: string; headRefOid: string; files: FilePage | null };
  }>(
    `query($id: ID!) {
      node(id: $id) { ... on PullRequest {
        baseRefOid headRefOid files(first: 100) { ${FILE_PAGE} }
      } }
    }`,
    { id: pr.id },
  );
  const [diff, files] = await Promise.all([
    invoke<string>("pr_diff", {
      repo: pr.repo,
      number: pr.number,
      base: node.baseRefOid,
      head: node.headRefOid,
    }),
    node.files ? remainingFiles(pr.id, node.files) : [],
  ]);
  return {
    head: node.headRefOid,
    diff,
    viewed: new Map(files.map((f) => [f.path, f.viewerViewedState])),
  };
}

/** The description as GitHub renders and sanitizes it, empty when there is none. */
export async function fetchDescription(pr: PullRequest): Promise<string> {
  const { node } = await graphql<{ node: { bodyHTML: string } }>(
    `query($id: ID!) { node(id: $id) { ... on PullRequest { bodyHTML } } }`,
    { id: pr.id },
  );
  return node.bodyHTML;
}

export async function setViewed(pr: PullRequest, path: string, viewed: boolean): Promise<void> {
  const mutation = viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
  const send = () =>
    graphql(
      `mutation($id: ID!, $path: String!) {
        ${mutation}(input: { pullRequestId: $id, path: $path }) { clientMutationId }
      }`,
      { id: pr.id, path },
    );
  const key = `${pr.id} ${path}`;
  const write = (lastWrites.get(key) ?? Promise.resolve()).then(send, send);
  lastWrites.set(key, write);
  writes.add(write);
  await write.finally(() => writes.delete(write));
}

/** Posts a review comment, on the whole file when there is no anchor, and returns its URL. */
export const postComment = (pr: PullRequest, head: string, path: string, body: string, anchor?: Anchor) =>
  invoke<string>("post_comment", {
    repo: pr.repo,
    number: pr.number,
    comment: { commit_id: head, path, body, ...(anchor ?? { subject_type: "file" }) },
  });

export const openOnGitHub = (url: string) => invoke<void>("open_on_github", { url });

const mutate = <T>(query: string, variables: Record<string, unknown>) =>
  invoke<T>("mutate", { query, variables });

export type MergeMethod = "MERGE" | "SQUASH" | "REBASE";
export type MergeState = "BEHIND" | "BLOCKED" | "CLEAN" | "DIRTY" | "HAS_HOOKS" | "UNKNOWN" | "UNSTABLE";

export interface MergeInfo {
  state: "OPEN" | "CLOSED" | "MERGED";
  /** Assigned or asked to review, and not the author, who GitHub will not let review. */
  canReview: boolean;
  canMerge: boolean;
  canMergeAsAdmin: boolean;
  isDraft: boolean;
  mergeState: MergeState;
  usesMergeQueue: boolean;
  isInMergeQueue: boolean;
  allowed: Record<MergeMethod, boolean>;
  defaultMethod: MergeMethod;
  deletesBranchOnMerge: boolean;
  commitCount: number;
  headRefName: string;
  baseRefName: string;
  /** What GitHub would fill the commit message with, for the methods that make a commit. */
  message: Record<"MERGE" | "SQUASH", { headline: string; body: string }>;
  unreviewedBelow: StackedPullRequest[];
  prior: PriorVerdict;
}

export interface StackedPullRequest {
  number: number;
  title: string;
  url: string;
}

interface StackEntry {
  position: number;
  pullRequest: StackedPullRequest & {
    id: string;
    state: MergeInfo["state"];
    headRefOid: string;
    reviews: { nodes: { commit: { oid: string } | null }[] };
    files: FilePage;
  };
}

/**
 * The open pull requests below `pr` in its stack, which merging it merges too, that nobody approved
 * at their head commit and you haven't viewed every file of.
 */
export async function unreviewedBelow(pr: PullRequest): Promise<StackedPullRequest[]> {
  // A query sent as a mutation, so that any error fails the check instead of reading as no stack.
  const { node } = await mutate<{
    node: { stackEntry: { position: number } | null; stack: { entries: { nodes: StackEntry[] } } | null };
  }>(
    `query($id: ID!) {
      node(id: $id) { ... on PullRequest {
        stackEntry { position }
        stack { entries(first: 100) { nodes { position pullRequest {
          id number title url state headRefOid
          reviews(states: APPROVED, last: 100) { nodes { commit { oid } } }
          files(first: 100) { ${FILE_PAGE} }
        } } } }
      } }
    }`,
    { id: pr.id },
  );
  if (!node.stackEntry || !node.stack) return [];
  const position = node.stackEntry.position;
  const below = node.stack.entries.nodes
    .filter((e) => e.position < position && e.pullRequest.state === "OPEN")
    .sort((a, b) => a.position - b.position)
    .map((e) => e.pullRequest);
  const reviewed = await Promise.all(
    below.map(async (p) => {
      if (p.reviews.nodes.some((r) => r.commit?.oid === p.headRefOid)) return true;
      const files = await remainingFiles(p.id, p.files);
      return files.every((f) => f.viewerViewedState === "VIEWED");
    }),
  );
  return below.filter((_, i) => !reviewed[i]).map(({ number, title, url }) => ({ number, title, url }));
}

const COMMENT_PAGE = "pageInfo { hasPreviousPage startCursor } nodes { id url body createdAt viewerDidAuthor }";

/** What the viewer already decided about `pr`, with approvals judged against the reviewed commit. */
async function priorVerdict(pr: PullRequest, head: string): Promise<PriorVerdict> {
  // Queries sent as mutations, so that any error fails the check instead of reading as no approval.
  const { node } = await mutate<{
    node: {
      latestOpinionatedReviews: { nodes: OpinionatedReview[] };
      repository: { object: { committedDate?: string } | null };
      comments: CommentPage;
    };
  }>(
    `query($id: ID!, $head: GitObjectID!) {
      node(id: $id) { ... on PullRequest {
        latestOpinionatedReviews(first: 100) { nodes { state url viewerDidAuthor commit { oid } } }
        repository { object(oid: $head) { ... on Commit { committedDate } } }
        comments(last: 100) { ${COMMENT_PAGE} }
      } }
    }`,
    { id: pr.id, head },
  );
  return findPriorVerdict(
    { oid: head, committedDate: node.repository.object?.committedDate ?? null },
    node.latestOpinionatedReviews.nodes,
    node.comments,
    async (before) => {
      const older = await mutate<{ node: { comments: CommentPage } }>(
        `query($id: ID!, $before: String!) {
          node(id: $id) { ... on PullRequest { comments(last: 100, before: $before) { ${COMMENT_PAGE} } } }
        }`,
        { id: pr.id, before },
      );
      return older.node.comments;
    },
  );
}

export async function fetchMergeInfo(pr: PullRequest, head: string): Promise<MergeInfo> {
  const [{ viewer, node }, unreviewed, prior] = await Promise.all([
    graphql<{
      viewer: { login: string };
      node: {
        state: MergeInfo["state"];
        viewerDidAuthor: boolean;
        viewerCanMergeAsAdmin: boolean;
        isDraft: boolean;
        mergeStateStatus: MergeState;
        isMergeQueueEnabled: boolean;
        isInMergeQueue: boolean;
        headRefName: string;
        baseRefName: string;
        commits: { totalCount: number };
        assignees: { nodes: { login: string }[] };
        reviewRequests: { nodes: { requestedReviewer: { login?: string } | null }[] };
        mergeHeadline: string;
        mergeBody: string;
        squashHeadline: string;
        squashBody: string;
        repository: {
          viewerPermission: string | null;
          viewerDefaultMergeMethod: MergeMethod;
          mergeCommitAllowed: boolean;
          squashMergeAllowed: boolean;
          rebaseMergeAllowed: boolean;
          deleteBranchOnMerge: boolean;
        };
      };
    }>(
      `query($id: ID!) {
        viewer { login }
        node(id: $id) { ... on PullRequest {
          state viewerDidAuthor viewerCanMergeAsAdmin isDraft mergeStateStatus
          isMergeQueueEnabled isInMergeQueue headRefName baseRefName commits { totalCount }
          assignees(first: 100) { nodes { login } }
          reviewRequests(first: 100) { nodes { requestedReviewer { ... on User { login } } } }
          mergeHeadline: viewerMergeHeadlineText(mergeType: MERGE)
          mergeBody: viewerMergeBodyText(mergeType: MERGE)
          squashHeadline: viewerMergeHeadlineText(mergeType: SQUASH)
          squashBody: viewerMergeBodyText(mergeType: SQUASH)
          repository {
            viewerPermission viewerDefaultMergeMethod deleteBranchOnMerge
            mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed
          }
        } }
      }`,
      { id: pr.id },
    ),
    unreviewedBelow(pr),
    priorVerdict(pr, head),
  ]);
  const { repository: repo } = node;
  const asked = [
    ...node.assignees.nodes.map((n) => n.login),
    ...node.reviewRequests.nodes.map((n) => n.requestedReviewer?.login),
  ];
  return {
    state: node.state,
    canReview: !node.viewerDidAuthor && asked.includes(viewer.login),
    canMerge: ["ADMIN", "MAINTAIN", "WRITE"].includes(repo.viewerPermission ?? ""),
    canMergeAsAdmin: node.viewerCanMergeAsAdmin,
    isDraft: node.isDraft,
    mergeState: node.mergeStateStatus,
    usesMergeQueue: node.isMergeQueueEnabled,
    isInMergeQueue: node.isInMergeQueue,
    allowed: { MERGE: repo.mergeCommitAllowed, SQUASH: repo.squashMergeAllowed, REBASE: repo.rebaseMergeAllowed },
    defaultMethod: repo.viewerDefaultMergeMethod,
    deletesBranchOnMerge: repo.deleteBranchOnMerge,
    commitCount: node.commits.totalCount,
    headRefName: node.headRefName,
    baseRefName: node.baseRefName,
    message: {
      MERGE: { headline: node.mergeHeadline, body: node.mergeBody },
      SQUASH: { headline: node.squashHeadline, body: node.squashBody },
    },
    unreviewedBelow: unreviewed,
    prior,
  };
}

export type Verdict = "APPROVE" | "REQUEST_CHANGES";

/** Submits a review of the reviewed commit, or posts the body as a comment, and returns its URL. */
export async function finishReview(
  pr: PullRequest,
  head: string,
  asReview: boolean,
  verdict: Verdict,
  body: string,
): Promise<string> {
  if (!asReview) {
    const { addComment } = await mutate<{ addComment: { commentEdge: { node: { url: string } } } }>(
      `mutation($id: ID!, $body: String!) {
        addComment(input: { subjectId: $id, body: $body }) { commentEdge { node { url } } }
      }`,
      { id: pr.id, body },
    );
    return addComment.commentEdge.node.url;
  }
  const { addPullRequestReview } = await mutate<{ addPullRequestReview: { pullRequestReview: { url: string } } }>(
    `mutation($id: ID!, $event: PullRequestReviewEvent!, $body: String, $head: GitObjectID!) {
      addPullRequestReview(input: { pullRequestId: $id, event: $event, body: $body, commitOID: $head }) {
        pullRequestReview { url }
      }
    }`,
    { id: pr.id, event: verdict, body: body || null, head },
  );
  return addPullRequestReview.pullRequestReview.url;
}

async function updateComment(id: string, body: string): Promise<string> {
  const { updateIssueComment } = await mutate<{ updateIssueComment: { issueComment: { url: string } } }>(
    `mutation($id: ID!, $body: String!) {
      updateIssueComment(input: { id: $id, body: $body }) { issueComment { url } }
    }`,
    { id, body },
  );
  return updateIssueComment.issueComment.url;
}

/** Approves the reviewed commit unless GitHub already has the viewer's approval of it, and returns the approval. */
export async function approve(pr: PullRequest, head: string, canReview: boolean): Promise<Pick<Approval, "by" | "url">> {
  const next = nextApproval(await priorVerdict(pr, head), canReview);
  switch (next.kind) {
    case "keep":
      return next.approval;
    case "review":
      return { by: "review", url: await finishReview(pr, head, true, "APPROVE", REVIEW_BODY) };
    case "update":
      return { by: "comment", url: await updateComment(next.id, approvalComment(head)) };
    case "comment":
      return { by: "comment", url: await finishReview(pr, head, false, "APPROVE", approvalComment(head)) };
  }
}

interface AsyncMerge {
  status: "pending" | "merged" | "enqueued" | "failed";
  details: { message: string; uuid?: string };
}

const MERGE_POLL_MS = 1000;
const MERGE_TIMEOUT_MS = 120_000;

/**
 * Merges directly with `method`, or adds to the merge queue when `method` is "QUEUE", through the
 * REST merge-async endpoint, the only one GitHub accepts for stacked pull requests. Refuses if
 * anything was pushed after `head`, the commit that was reviewed.
 */
export async function mergePullRequest(
  pr: PullRequest,
  head: string,
  method: MergeMethod | "QUEUE",
  commit?: { headline: string; body: string },
): Promise<"merged" | "enqueued"> {
  const where = { repo: pr.repo, number: pr.number };
  const request =
    method === "QUEUE"
      ? { sha: head, merge_action: "merge_queue" }
      : {
          sha: head,
          merge_action: "direct_merge",
          merge_method: method.toLowerCase(),
          ...(commit && { commit_title: commit.headline, commit_message: commit.body }),
        };
  let merge = await invoke<AsyncMerge>("merge_async", { ...where, request });
  const uuid = merge.details.uuid;
  const deadline = Date.now() + MERGE_TIMEOUT_MS;
  while (merge.status === "pending") {
    if (!uuid) throw new Error(merge.details.message);
    if (Date.now() > deadline) throw new Error("GitHub is still merging this pull request. Check it on GitHub.");
    await new Promise((resolve) => setTimeout(resolve, MERGE_POLL_MS));
    merge = await invoke<AsyncMerge>("merge_async_status", { ...where, uuid });
  }
  if (merge.status === "failed") throw new Error(merge.details.message);
  return merge.status;
}

/** The head branch's ref, when it is still there and the viewer may delete it. */
export async function deletableHeadRef(pr: PullRequest): Promise<string | null> {
  const { node } = await graphql<{ node: { viewerCanDeleteHeadRef: boolean; headRef: { id: string } | null } }>(
    `query($id: ID!) { node(id: $id) { ... on PullRequest { viewerCanDeleteHeadRef headRef { id } } } }`,
    { id: pr.id },
  );
  return node.viewerCanDeleteHeadRef ? (node.headRef?.id ?? null) : null;
}

export async function deleteRef(id: string): Promise<void> {
  await mutate(`mutation($id: ID!) { deleteRef(input: { refId: $id }) { clientMutationId } }`, { id });
}
