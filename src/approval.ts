export const REVIEW_BODY = "Approved with Patch Review.";

/** A comment doesn't belong to a commit the way a review does, so it names the one it approves. */
export const approvalComment = (head: string) => `Approved with Patch Review at ${head}.`;

/** What versions up to 0.2.2 posted. */
const LEGACY_COMMENT = "Approved.";
const APPROVAL_COMMENT = /^Approved with Patch Review at ([0-9a-f]{40,64})\.$/;

export interface Commit {
  oid: string;
  committedDate: string | null;
}

/** The latest review by each person that approved, requested changes, or was dismissed. */
export interface OpinionatedReview {
  state: "APPROVED" | "CHANGES_REQUESTED" | "DISMISSED";
  url: string;
  viewerDidAuthor: boolean;
  commit: { oid: string } | null;
}

export interface IssueComment {
  id: string;
  url: string;
  body: string;
  createdAt: string;
  viewerDidAuthor: boolean;
}

/** Comments oldest first, with the cursor of the page before them. */
export interface CommentPage {
  pageInfo: { hasPreviousPage: boolean; startCursor: string | null };
  nodes: IssueComment[];
}

/** `isCurrent` when it covers the commit being reviewed. */
export type Approval =
  | { by: "review"; url: string; isCurrent: boolean }
  | { by: "comment"; url: string; isCurrent: boolean; id: string };

/** What the viewer already decided about a pull request. */
export interface PriorVerdict {
  hasReviewed: boolean;
  approval: Approval | null;
}

export type NextApproval =
  | { kind: "keep"; approval: Approval }
  | { kind: "review" }
  | { kind: "update"; id: string }
  | { kind: "comment" };

function approvalIn(comment: IssueComment, head: Commit): Approval | null {
  if (!comment.viewerDidAuthor) return null;
  const { id, url } = comment;
  const body = comment.body.trim();
  if (body === LEGACY_COMMENT) {
    const isCurrent = !head.committedDate || Date.parse(comment.createdAt) >= Date.parse(head.committedDate);
    return { by: "comment", id, url, isCurrent };
  }
  const commit = APPROVAL_COMMENT.exec(body)?.[1];
  return commit ? { by: "comment", id, url, isCurrent: commit === head.oid } : null;
}

/** Finds the viewer's standing approval, reading back through the comments until one turns up. */
export async function findPriorVerdict(
  head: Commit,
  reviews: OpinionatedReview[],
  comments: CommentPage,
  commentsBefore: (cursor: string) => Promise<CommentPage>,
): Promise<PriorVerdict> {
  const review = reviews.find((r) => r.viewerDidAuthor);
  if (review) {
    const approved = review.state === "APPROVED";
    return {
      hasReviewed: true,
      approval: approved ? { by: "review", url: review.url, isCurrent: review.commit?.oid === head.oid } : null,
    };
  }
  let page = comments;
  while (true) {
    for (const comment of page.nodes.toReversed()) {
      const approval = approvalIn(comment, head);
      if (approval) return { hasReviewed: false, approval };
    }
    const { hasPreviousPage, startCursor } = page.pageInfo;
    if (!hasPreviousPage || !startCursor) return { hasReviewed: false, approval: null };
    page = await commentsBefore(startCursor);
  }
}

/**
 * What approving does given what is already there. GitHub drops a review request once it is answered,
 * so having reviewed before allows a review as well as `canReview` does.
 */
export function nextApproval({ hasReviewed, approval }: PriorVerdict, canReview: boolean): NextApproval {
  const asReview = canReview || hasReviewed;
  if (approval?.isCurrent && (approval.by === "review" || !asReview)) return { kind: "keep", approval };
  if (asReview) return { kind: "review" };
  return approval?.by === "comment" ? { kind: "update", id: approval.id } : { kind: "comment" };
}
