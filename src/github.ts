import { invoke } from "@tauri-apps/api/core";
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
  files?: FilePage | null;
}

const MINE = "(author:@me OR assignee:@me)";
const PR_FIELDS = `
  id number title url isDraft merged updatedAt mergedAt additions deletions changedFiles
  viewerDidAuthor author { login } repository { nameWithOwner }`;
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

export async function setViewed(pr: PullRequest, path: string, viewed: boolean): Promise<void> {
  const mutation = viewed ? "markFileAsViewed" : "unmarkFileAsViewed";
  const write = graphql(
    `mutation($id: ID!, $path: String!) {
      ${mutation}(input: { pullRequestId: $id, path: $path }) { clientMutationId }
    }`,
    { id: pr.id, path },
  );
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
