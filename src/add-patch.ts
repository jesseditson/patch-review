import { type FileDiff, type Hunk, type Use, renderHunk, splitHunk } from "./diff.ts";
import { type LineRange, formatLines, parseLines } from "./line-comment.ts";

/**
 * The prompt loop of git's add-patch.c (`patch_update_file`), one file at a time. A generator
 * stands in for the blocking reads: it yields whenever git would wait for a line of input.
 */

export interface Wording {
  prompt: Record<"hunk" | "mode" | "added" | "deleted" | "renamed" | "binary", string>;
  help: Record<"y" | "n" | "q" | "a" | "d" | "e", string>;
  /** In a review, n asks for a comment, and j and k are keys the caller scrolls with. */
  mode: "git" | "review";
}

export const VIEW_WORDING: Wording = {
  prompt: {
    hunk: "Mark this hunk viewed",
    mode: "Mark mode change viewed",
    added: "Mark addition viewed",
    deleted: "Mark deletion viewed",
    renamed: "Mark rename viewed",
    binary: "Mark binary file viewed",
  },
  help: {
    y: "mark this hunk viewed",
    n: "comment on lines of this hunk and mark it viewed, or leave it unviewed",
    q: "quit; do not mark this hunk or any of the remaining ones viewed",
    a: "mark this hunk and all later hunks in the file viewed",
    d: "do not mark this hunk or any of the later hunks in the file viewed",
    e: "manually edit the current hunk and suggest the result on GitHub",
  },
  mode: "review",
};

export type Read =
  | { kind: "command" | "goto" | "regex"; prompt: string }
  | { kind: "edit"; hunk: Hunk }
  | { kind: "lines"; hunk: Hunk; prompt: string }
  /** Without a hunk, the comment is on the file. */
  | { kind: "comment"; hunk?: Hunk; lines?: LineRange; prompt: string };

export type Input =
  | { kind: "line"; text: string }
  | { kind: "edited"; applied: boolean }
  | { kind: "commented" }
  | { kind: "cancelled" }
  | { kind: "jump"; path: string };

export interface Output {
  fileHeader(file: FileDiff): void;
  hunk(file: FileDiff, index: number, usePager: boolean): void;
  text(line: string): void;
  error(line: string): void;
  decided(file: FileDiff): void;
}

export type Outcome =
  | { kind: "next" }
  | { kind: "quit" }
  | { kind: "undo" }
  | { kind: "jump"; path: string };

/** What one command decided, for u to take back. */
export interface Decision {
  file: FileDiff;
  /** Each hunk it decided and what that was before. Without a hunk, the change is to `headUse`. */
  changes: { hunk: Hunk | undefined; was: Use }[];
  /** What it left on GitHub. */
  posted?: "comment" | "suggestion";
}

export interface Visit {
  /**
   * Opens a file whose hunks are all decided, which git has no way to do, and holds it open
   * until something is decided again.
   */
  revisit?: boolean;
  /** The hunk to start on, instead of the first undecided one. */
  startAt?: Hunk;
  /** The file was open just before, so its header is not repeated. */
  isContinued?: boolean;
  /** Collects each decision, and is what makes u available. */
  decisions?: Decision[];
}

export const NOTHING_TO_UNDO = "No decision to undo";

const GOTO_PAGE = 20;
const SUMMARY_HEADER_WIDTH = 20;
const SUMMARY_LINE_WIDTH = 80;

function summarize(hunk: Hunk): string {
  const ranges = ` -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} `;
  const firstChange = hunk.lines.find((l) => l[0] === "+" || l[0] === "-") ?? "";
  return (ranges.padEnd(SUMMARY_HEADER_WIDTH) + firstChange).slice(0, SUMMARY_LINE_WIDTH);
}

function promptKind(file: FileDiff, index: number): keyof Wording["prompt"] {
  if (file.kind === "deleted" || file.kind === "added") return file.kind;
  if (file.hasModeChange && index === 0) return "mode";
  if (!file.hunks.length && file.kind === "renamed") return "renamed";
  if (file.kind === "binary") return "binary";
  return "hunk";
}

type CommentReply = Extract<Input, { kind: "commented" | "cancelled" | "jump" }> | { kind: "none" };

function* askForComment(hunk: Hunk | undefined, out: Output): Generator<Read, CommentReply, Input> {
  if (!hunk || hunk.isModeChange) {
    const prompt = "Comment on this file (return alone leaves it unviewed): ";
    const reply: Input = yield { kind: "comment", prompt };
    return reply.kind === "line" || reply.kind === "edited" ? { kind: "none" } : reply;
  }
  for (;;) {
    const picked: Input = yield {
      kind: "lines",
      hunk,
      prompt: "Comment on which lines? Drag over them or enter 12 or 12-18 (return alone leaves them unviewed): ",
    };
    if (picked.kind === "edited") continue;
    if (picked.kind !== "line") return picked;
    if (!picked.text.trim()) return { kind: "none" };
    const lines = parseLines(hunk, picked.text);
    if (typeof lines === "string") {
      out.error(lines);
      continue;
    }
    const noun = lines.from === lines.to ? "line" : "lines";
    const prompt = `Comment on ${noun} ${formatLines(hunk, lines)}: `;
    const reply: Input = yield { kind: "comment", hunk, lines, prompt };
    if (reply.kind !== "line" && reply.kind !== "edited") return reply;
  }
}

export function* patchFile(
  file: FileDiff,
  wording: Wording,
  out: Output,
  { revisit = false, startAt, isContinued = false, decisions }: Visit = {},
): Generator<Read, Outcome, Input> {
  const { hunks } = file;
  const head = {
    get use() {
      return file.headUse;
    },
    set use(use: Use) {
      file.headUse = use;
    },
  };
  const record = (decided: (Hunk | undefined)[], posted?: Decision["posted"]) =>
    decisions?.push({
      file,
      changes: decided.map((hunk) => ({ hunk, was: (hunk ?? head).use })),
      posted,
    });
  let index = Math.max(
    0,
    hunks.findIndex((h) => (startAt ? h === startAt : h.use === "undecided")),
  );
  let rendered = -1;
  let usePager = false;
  let holdOpen = revisit;
  let quit = false;
  const inReview = wording.mode === "review";

  if (!isContinued) out.fileHeader(file);
  for (;;) {
    if (index >= hunks.length) index = 0;
    const hunk = hunks[index];
    const target = hunk ?? head;

    const undecidedFrom = (step: number) => {
      for (let i = 1; i < hunks.length; i++) {
        const at = (index + step * i + hunks.length * i) % hunks.length;
        if (hunks[at]!.use === "undecided") return at;
      }
      return -1;
    };
    const previousUndecided = undecidedFrom(-1);
    const nextUndecided = undecidedFrom(1);

    if (
      !holdOpen &&
      previousUndecided < 0 &&
      nextUndecided < 0 &&
      target.use !== "undecided"
    ) {
      break;
    }

    const allowed = {
      k: !inReview && previousUndecided >= 0,
      K: hunks.length > 1,
      j: !inReview && nextUndecided >= 0,
      J: hunks.length > 1,
      g: hunks.length > 1,
      "/": hunks.length > 1,
      s: !!hunk && hunk.splittableInto > 1,
      e: !!hunk && !hunk.isModeChange && file.kind !== "deleted",
      p: !!hunk,
      P: !!hunk,
      u: inReview && !!decisions?.length,
    };
    if (hunk && rendered !== index) {
      out.hunk(file, index, usePager);
      rendered = index;
      usePager = false;
    }

    const keys = Object.entries(allowed)
      .filter(([, ok]) => ok)
      .map(([key]) => `,${key}`)
      .join("");
    const was =
      target.use === "use" ? " (was: y)" : target.use === "skip" ? " (was: n)" : "";
    const line: Input = yield {
      kind: "command",
      prompt: `(${index + 1}/${hunks.length || 1}) ${wording.prompt[promptKind(file, index)]}${was} [y,n,q,a,d${keys},?]? `,
    };
    if (line.kind === "jump") return line;
    if (line.kind !== "line" || !line.text) continue;
    const answer = line.text;
    const key = answer[0]!;
    const command = key.toLowerCase();

    if (answer.length !== 1 && command !== "g" && command !== "/") {
      out.error(`Only one letter is expected, got '${answer}'`);
      continue;
    }

    if (command === "y" || command === "n") {
      let use: Use = command === "y" ? "use" : "skip";
      let posted: Decision["posted"];
      if (inReview && command === "n") {
        const reply = yield* askForComment(hunk, out);
        if (reply.kind === "jump") return reply;
        if (reply.kind === "cancelled") continue;
        if (reply.kind === "commented") {
          use = "use";
          posted = "comment";
        }
      }
      record([hunk], posted);
      target.use = use;
      holdOpen = false;
      index = nextUndecided < 0 ? hunks.length : nextUndecided;
      out.decided(file);
    } else if (command === "a" || command === "d" || command === "q") {
      const use = command === "a" ? "use" : "skip";
      const rest = hunks.length ? hunks.slice(index) : [undefined];
      const undecided = rest.filter((later) => (later ?? head).use === "undecided");
      record(undecided.length ? undecided : [hunk]);
      for (const later of undecided) (later ?? head).use = use;
      index = Math.max(0, hunks.findIndex((h) => h.use === "undecided"));
      holdOpen = false;
      out.decided(file);
      if (command === "q") {
        quit = true;
        break;
      }
    } else if (key === "K") {
      if (allowed.K) index = (index + hunks.length - 1) % hunks.length;
      else out.error("No other hunk");
    } else if (key === "J") {
      if (allowed.J) index = (index + 1) % hunks.length;
      else out.error("No other hunk");
    } else if (!inReview && key === "k") {
      if (allowed.k) index = previousUndecided;
      else out.error("No other undecided hunk");
    } else if (!inReview && key === "j") {
      if (allowed.j) index = nextUndecided;
      else out.error("No other undecided hunk");
    } else if (command === "g") {
      if (!allowed.g) {
        out.error("No other hunks to goto");
        continue;
      }
      let choice = answer.slice(1).trim();
      let from = Math.max(index - GOTO_PAGE / 2, file.hasModeChange ? 1 : 0);
      while (!choice) {
        const to = Math.min(from + GOTO_PAGE, hunks.length);
        for (; from < to; from++) {
          const listed = hunks[from]!;
          const mark = listed.use === "use" ? "+" : listed.use === "skip" ? "-" : " ";
          out.text(`${mark}${String(from + 1).padStart(2)}: ${summarize(listed)}`);
        }
        const more = from < hunks.length ? " (<ret> to see more)" : "";
        const reply: Input = yield { kind: "goto", prompt: `go to which hunk${more}? ` };
        if (reply.kind === "jump") return reply;
        if (reply.kind === "line") choice = reply.text;
      }
      const number = /^\s*[+-]?\d+$/.test(choice) ? Number(choice) : NaN;
      if (Number.isNaN(number)) out.error(`Invalid number: '${choice}'`);
      else if (number > 0 && number <= hunks.length) index = number - 1;
      else {
        const noun = hunks.length === 1 ? "hunk" : "hunks";
        out.error(`Sorry, only ${hunks.length} ${noun} available.`);
      }
    } else if (command === "/") {
      if (!allowed["/"]) {
        out.error("No other hunks to search");
        continue;
      }
      let pattern = answer.slice(1);
      if (!pattern) {
        const reply: Input = yield { kind: "regex", prompt: "search for regex? " };
        if (reply.kind === "jump") return reply;
        if (reply.kind !== "line" || !reply.text) continue;
        pattern = reply.text;
      }
      let regex: RegExp;
      try {
        regex = new RegExp(pattern, "m");
      } catch (e) {
        out.error(`Malformed search regexp ${pattern}: ${(e as Error).message}`);
        continue;
      }
      const order = hunks.map((_, i) => (index + i) % hunks.length);
      const found = order.find((i) => regex.test(renderHunk(hunks[i]!).join("\n")));
      if (found === undefined) out.error("No hunk matches the given pattern");
      else index = found;
    } else if (key === "s") {
      if (!allowed.s) out.error("Sorry, cannot split this hunk");
      else {
        const parts = splitHunk(hunk!);
        hunks.splice(index, 1, ...parts);
        for (const decision of decisions ?? []) {
          decision.changes = decision.changes.flatMap((change) =>
            change.hunk === hunk ? parts.map((part) => ({ ...change, hunk: part })) : [change],
          );
        }
        out.text(`Split into ${parts.length} hunks.`);
        rendered = -1;
      }
    } else if (key === "e") {
      if (!allowed.e) out.error("Sorry, cannot edit this hunk");
      else {
        const reply: Input = yield { kind: "edit", hunk: hunk! };
        if (reply.kind === "jump") return reply;
        if (reply.kind === "edited" && reply.applied) {
          record([hunk], "suggestion");
          hunk!.use = "use";
          holdOpen = false;
          index = nextUndecided < 0 ? hunks.length : nextUndecided;
          out.decided(file);
        }
      }
    } else if (inReview && command === "u") {
      if (allowed.u) return { kind: "undo" };
      out.error(NOTHING_TO_UNDO);
    } else if (command === "p") {
      rendered = -1;
      usePager = key === "P";
    } else if (key === "?") {
      const help: [string, string, boolean][] = [
        ["y", wording.help.y, true],
        ["n", wording.help.n, true],
        ["q", wording.help.q, true],
        ["a", wording.help.a, true],
        ["d", wording.help.d, true],
        ["j", "go to the next undecided hunk, roll over at the bottom", allowed.j],
        ["J", "go to the next hunk, roll over at the bottom", allowed.J],
        ["k", "go to the previous undecided hunk, roll over at the top", allowed.k],
        ["K", "go to the previous hunk, roll over at the top", allowed.K],
        ["g", "select a hunk to go to", allowed.g],
        ["/", "search for a hunk matching the given regex", allowed["/"]],
        ["s", "split the current hunk into smaller hunks", allowed.s],
        ["e", wording.help.e, allowed.e],
        ["p", "print the current hunk", allowed.p],
        ["P", "print the current hunk using the pager", allowed.P],
        ["u", "undo the last decision and go back to its hunk", allowed.u],
        ["j", "scroll the hunk down 10 lines, without return", inReview],
        ["k", "scroll the hunk up 10 lines, without return", inReview],
        ["?", "print help", true],
      ];
      for (const [k, text, ok] of help) if (ok) out.text(`${k} - ${text}`);
    } else {
      out.error(`Unknown command '${answer}' (use '?' for help)`);
    }
  }
  return quit ? { kind: "quit" } : { kind: "next" };
}
