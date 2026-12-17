import type { Hunk } from "./diff.ts";
import type { Anchor } from "./line-comment.ts";

export interface Suggestion {
  anchor: Anchor;
  body: string;
}

export const newSideLines = (hunk: Hunk) =>
  hunk.lines.filter((l) => l[0] !== "-" && l[0] !== "\\").map((l) => l.slice(1));

/** Narrows an edited hunk to the lines that differ, or returns null when none do. */
export function suggestionFor(hunk: Hunk, editedText: string): Suggestion | null {
  const before = newSideLines(hunk);
  const after = editedText.split("\n");
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start++;
  if (start === before.length && start === after.length) return null;
  let end = 0;
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  ) {
    end++;
  }
  // A suggestion replaces existing lines, so a pure insertion also takes in a neighbour.
  if (start === before.length - end) {
    if (start > 0) start--;
    else end--;
  }
  const replacement = after.slice(start, after.length - end);
  const longestFence = Math.max(2, ...(replacement.join("\n").match(/`+/g) ?? []).map((f) => f.length));
  const fence = "`".repeat(longestFence + 1);
  const first = hunk.newStart + start;
  const last = hunk.newStart + before.length - end - 1;
  return {
    anchor: {
      ...(first < last && { start_line: first, start_side: "RIGHT" }),
      line: last,
      side: "RIGHT",
    },
    body: [`${fence}suggestion`, ...replacement, fence].join("\n"),
  };
}
