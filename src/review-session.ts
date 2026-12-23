import {
  type Decision,
  type Input,
  NOTHING_TO_UNDO,
  type Outcome,
  type Output,
  type Read,
  VIEW_WORDING,
  patchFile,
} from "./add-patch.ts";
import { type FileDiff, type Hunk, type Use, splitHunk } from "./diff.ts";
import type { ViewedState } from "./github.ts";

export interface SessionOutput extends Output {
  /** The session has moved off a file, whose decisions are settled for now. */
  left(file: FileDiff): void;
  /** A decision about the file was taken back. The file may not be the open one. */
  undone(file: FileDiff): void;
}

export type SessionRead = Read | { kind: "done"; canUndo: boolean };

function hashText(text: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36);
}

/** Identifies a hunk by its text alone, so it is recognised after a push moves it. */
export const hunkKey = (hunk: Hunk) => hashText(hunk.lines.join("\n"));

const uses = (file: FileDiff): Use[] =>
  file.hunks.length ? file.hunks.map((h) => h.use) : [file.headUse];

export const isViewed = (file: FileDiff) => uses(file).every((use) => use === "use");
export const isDecided = (file: FileDiff) => !uses(file).includes("undecided");

export const isSkipped = (file: FileDiff) => uses(file).includes("skip");

export const viewedHunkKeys = (file: FileDiff) =>
  file.hunks.filter((h) => h.use === "use").map(hunkKey);

function setAll(file: FileDiff, use: Use) {
  file.headUse = use;
  for (const hunk of file.hunks) hunk.use = use;
}

/**
 * Asks again about the hunks that were passed over, and only those. Returns the decisions that
 * are left to undo.
 */
function reopen(file: FileDiff, decisions: Decision[]): Decision[] {
  const left = decisions.flatMap((decision) => {
    if (decision.file !== file) return [decision];
    const changes = decision.changes.filter(({ hunk }) => (hunk?.use ?? file.headUse) !== "skip");
    return changes.length ? [{ ...decision, changes }] : [];
  });
  if (file.headUse === "skip") file.headUse = "undecided";
  for (const hunk of file.hunks) if (hunk.use === "skip") hunk.use = "undecided";
  return left;
}

/** Applies GitHub's per-file state and the hunks recorded on this Mac to a fresh diff. */
export function restoreDecisions(file: FileDiff, state: ViewedState, savedKeys: string[]) {
  if (state === "VIEWED") return setAll(file, "use");
  const left = [...savedKeys];
  const take = (hunk: Hunk) => {
    const at = left.indexOf(hunkKey(hunk));
    if (at < 0) return false;
    left.splice(at, 1);
    hunk.use = "use";
    return true;
  };
  file.hunks = file.hunks.flatMap((hunk) => {
    if (take(hunk)) return [hunk];
    const parts = splitHunk(hunk);
    return parts.length > 1 && parts.filter(take).length ? parts : [hunk];
  });
  // Unviewed on GitHub with every hunk recorded here means it was unticked there.
  if (state === "UNVIEWED" && isViewed(file)) setAll(file, "undecided");
}

/** Goes through every unviewed file in order, as git add -p does with unstaged ones. */
export function* reviewFiles(
  files: FileDiff[],
  out: SessionOutput,
): Generator<SessionRead, void, Input> {
  const pending = new Set(files.filter((f) => !isViewed(f)));
  const nextAfter = (file: FileDiff) => {
    const at = files.indexOf(file);
    return [...files.slice(at + 1), ...files.slice(0, at)].find((f) => pending.has(f));
  };
  let decisions: Decision[] = [];
  const undo = () => {
    const decision = decisions.pop();
    if (!decision) {
      out.error(NOTHING_TO_UNDO);
      return;
    }
    const { file, changes, posted } = decision;
    for (const { hunk, was } of changes) {
      if (hunk) hunk.use = was;
      else file.headUse = was;
    }
    pending.add(file);
    if (posted) out.text(`Your ${posted} is still on GitHub.`);
    out.undone(file);
    return decision;
  };

  let current = files.find((f) => pending.has(f));
  let undone: Decision | undefined;
  let isContinued = false;
  for (;;) {
    if (!current) {
      const reply: Input = yield { kind: "done", canUndo: decisions.length > 0 };
      if (reply.kind === "jump") {
        current = files.find((f) => f.path === reply.path);
      } else if (reply.kind === "line" && reply.text.toLowerCase() === "u") {
        undone = undo();
        current = undone?.file;
      } else {
        return;
      }
      continue;
    }
    const file: FileDiff = current;
    if (!undone) decisions = reopen(file, decisions);
    const outcome: Outcome = yield* patchFile(file, VIEW_WORDING, out, {
      revisit: !!undone || isViewed(file),
      startAt: undone?.changes[0]?.hunk,
      isContinued,
      decisions,
    });
    undone = outcome.kind === "undo" ? undo() : undefined;
    isContinued = undone?.file === file;
    if (isContinued) continue;
    if (isDecided(file)) pending.delete(file);
    out.left(file);
    if (outcome.kind === "quit") return;
    if (undone) current = undone.file;
    else if (outcome.kind === "jump") current = files.find((f) => f.path === outcome.path);
    else current = nextAfter(file);
  }
}
