import type { PullRequest } from "./github.ts";

export interface Stack {
  root: PullRequest;
  /** The pull requests built on the root, each after the one it is based on. */
  dependents: PullRequest[];
}

/** Groups pull requests based on another one's branch under it, in the order of the roots. */
export function groupIntoStacks(prs: PullRequest[]): Stack[] {
  const byHead = new Map<string, PullRequest>();
  for (const pr of prs) if (pr.headRepo === pr.repo) byHead.set(`${pr.repo}:${pr.headRef}`, pr);

  const children = new Map<PullRequest, PullRequest[]>();
  const roots: PullRequest[] = [];
  for (const pr of prs) {
    const parent = byHead.get(`${pr.repo}:${pr.baseRef}`);
    if (parent) children.set(parent, [...(children.get(parent) ?? []), pr]);
    else roots.push(pr);
  }

  const placed = new Set<PullRequest>();
  const stack = (root: PullRequest): Stack => {
    const dependents: PullRequest[] = [];
    const visit = (pr: PullRequest) => {
      placed.add(pr);
      for (const child of (children.get(pr) ?? []).sort((a, b) => a.number - b.number)) {
        if (placed.has(child)) continue;
        dependents.push(child);
        visit(child);
      }
    };
    visit(root);
    return { root, dependents };
  };
  const stacks = roots.map(stack);
  for (const pr of prs) if (!placed.has(pr)) stacks.push(stack(pr));
  return stacks;
}
