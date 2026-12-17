import { type Hunk, lineNumbers } from "./diff.ts";

/** Indexes into a hunk's lines, both included. */
export interface LineRange {
  from: number;
  to: number;
}

type Side = "LEFT" | "RIGHT";

/** Where a comment goes, in the names GitHub's REST API uses. */
export interface Anchor {
  start_line?: number;
  start_side?: Side;
  line: number;
  side: Side;
}

/** New-side line numbers, or for a deleted line its old number after a minus. */
const labels = (hunk: Hunk) =>
  lineNumbers(hunk).map((n) => (n.new !== null ? String(n.new) : n.old !== null ? `-${n.old}` : null));

export function formatLines(hunk: Hunk, { from, to }: LineRange): string {
  const names = labels(hunk);
  return from === to ? names[from]! : `${names[from]}-${names[to]}`;
}

/** Reads what `formatLines` writes, or returns what is wrong with it. */
export function parseLines(hunk: Hunk, text: string): LineRange | string {
  const match = /^\s*(-?\d+)\s*(?:-\s*(-?\d+)\s*)?$/.exec(text);
  if (!match) return "Enter a line number or a range such as 12-18, with - before a deleted line's number.";
  const names = labels(hunk);
  const ends = [match[1]!, match[2] ?? match[1]!];
  const missing = ends.find((end) => !names.includes(end));
  if (missing !== undefined) return `Line ${missing} is not in this hunk.`;
  const [a, b] = ends.map((end) => names.indexOf(end)) as [number, number];
  return { from: Math.min(a, b), to: Math.max(a, b) };
}

export function anchorOf(hunk: Hunk, { from, to }: LineRange): Anchor {
  const numbers = lineNumbers(hunk);
  const side: Side = numbers[to]!.new === null ? "LEFT" : "RIGHT";
  const on = (i: number, side: Side) => (side === "LEFT" ? numbers[i]!.old : numbers[i]!.new);
  const end = { line: on(to, side)!, side };
  if (from === to) return end;
  // An unchanged line is on both sides, so it starts the range on the side the range ends on.
  const startSide = on(from, side) !== null ? side : side === "LEFT" ? "RIGHT" : "LEFT";
  return { start_line: on(from, startSide)!, start_side: startSide, ...end };
}
