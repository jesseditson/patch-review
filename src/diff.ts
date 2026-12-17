export type Use = "undecided" | "use" | "skip";

export interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** What follows the closing `@@`, usually the enclosing function. */
  extra: string;
  /** Body lines, each with its leading marker. A mode change is a hunk with no range. */
  lines: string[];
  isModeChange: boolean;
  splittableInto: number;
  use: Use;
}

export type FileKind = "modified" | "added" | "deleted" | "renamed" | "binary";

export interface FileDiff {
  path: string;
  oldPath: string;
  kind: FileKind;
  header: string[];
  hasModeChange: boolean;
  hunks: Hunk[];
  /** The decision for a file with no hunks: binary, empty or purely renamed. */
  headUse: Use;
  additions: number;
  deletions: number;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 };

function unquote(path: string): string {
  if (!path.startsWith('"')) return path;
  const bytes: number[] = [];
  const inner = path.slice(1, path.lastIndexOf('"'));
  for (let i = 0; i < inner.length; ) {
    const octal = /^\\([0-7]{3})/.exec(inner.slice(i, i + 4));
    if (octal) {
      bytes.push(parseInt(octal[1]!, 8));
      i += 4;
    } else if (inner[i] === "\\") {
      const c = inner[i + 1]!;
      bytes.push(ESCAPES[c] ?? c.charCodeAt(0));
      i += 2;
    } else {
      const char = String.fromCodePoint(inner.codePointAt(i)!);
      bytes.push(...new TextEncoder().encode(char));
      i += char.length;
    }
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** Git ends a `---`/`+++` path that contains a space with a tab. */
const sidePath = (line: string) => unquote(line.slice(4).replace(/\t$/, "")).slice(2);

function pathsFromGitLine(line: string): [string, string] {
  const rest = line.slice("diff --git ".length);
  const quoted = /^("(?:[^"\\]|\\.)*") ("(?:[^"\\]|\\.)*")$/.exec(rest);
  if (quoted) return [unquote(quoted[1]!).slice(2), unquote(quoted[2]!).slice(2)];
  // Without rename lines both names are the same, so the line splits at its middle.
  const middle = (rest.length - 1) / 2;
  return [rest.slice(2, middle), rest.slice(middle + 3)];
}

export function countSplits(lines: string[]): number {
  let groups = 0;
  let inChange = false;
  for (const line of lines) {
    if (line[0] === "\\") continue;
    const change = line[0] === "+" || line[0] === "-";
    if (change && !inChange) groups++;
    inChange = change;
  }
  return groups;
}

export function parseDiff(text: string): FileDiff[] {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const files: FileDiff[] = [];
  let i = 0;
  while (i < lines.length) {
    if (!lines[i]!.startsWith("diff --git ")) {
      i++;
      continue;
    }
    const [oldName, newName] = pathsFromGitLine(lines[i]!);
    const file: FileDiff = {
      path: newName,
      oldPath: oldName,
      kind: "modified",
      header: [],
      hasModeChange: false,
      hunks: [],
      headUse: "undecided",
      additions: 0,
      deletions: 0,
    };
    const modes: string[] = [];
    do {
      const line = lines[i]!;
      if (line.startsWith("old mode ") || line.startsWith("new mode ")) modes.push(line);
      else file.header.push(line);
      if (line.startsWith("new file mode ")) file.kind = "added";
      else if (line.startsWith("deleted file mode ")) file.kind = "deleted";
      else if (line.startsWith("rename from ")) file.oldPath = unquote(line.slice(12));
      else if (line.startsWith("rename to ")) {
        file.path = unquote(line.slice(10));
        file.kind = "renamed";
      } else if (line.startsWith("--- ") && !line.startsWith("--- /dev/null")) {
        file.oldPath = sidePath(line);
      } else if (line.startsWith("+++ ") && !line.startsWith("+++ /dev/null")) {
        file.path = sidePath(line);
      } else if (line.startsWith("Binary files ") || line === "GIT binary patch") {
        file.kind = "binary";
      }
      i++;
    } while (i < lines.length && !/^(diff --git |@@ )/.test(lines[i]!));

    if (modes.length) {
      file.hasModeChange = true;
      file.hunks.push({
        oldStart: 0,
        oldCount: 0,
        newStart: 0,
        newCount: 0,
        extra: "",
        lines: modes,
        isModeChange: true,
        splittableInto: 0,
        use: "undecided",
      });
    }

    while (i < lines.length && lines[i]!.startsWith("@@ ")) {
      const match = HUNK_HEADER.exec(lines[i]!);
      if (!match) throw new Error(`Unreadable hunk header in ${file.path}: ${lines[i]}`);
      i++;
      const oldCount = Number(match[2] ?? 1);
      const newCount = Number(match[4] ?? 1);
      const body: string[] = [];
      let oldLeft = oldCount;
      let newLeft = newCount;
      while (i < lines.length && (oldLeft > 0 || newLeft > 0 || lines[i]!.startsWith("\\"))) {
        const line = lines[i++]!;
        const marker = line[0] ?? " ";
        if (marker === "+") {
          newLeft--;
          file.additions++;
        } else if (marker === "-") {
          oldLeft--;
          file.deletions++;
        } else if (marker !== "\\") {
          oldLeft--;
          newLeft--;
        }
        body.push(line === "" ? " " : line);
      }
      file.hunks.push({
        oldStart: Number(match[1]),
        oldCount,
        newStart: Number(match[3]),
        newCount,
        extra: match[5]!,
        lines: body,
        isModeChange: false,
        splittableInto: countSplits(body),
        use: "undecided",
      });
    }
    files.push(file);
  }
  return files;
}

const range = (start: number, count: number) => (count === 1 ? `${start}` : `${start},${count}`);

export function hunkHeader(hunk: Hunk): string {
  return `@@ -${range(hunk.oldStart, hunk.oldCount)} +${range(hunk.newStart, hunk.newCount)} @@${hunk.extra}`;
}

export function renderHunk(hunk: Hunk): string[] {
  return hunk.isModeChange ? hunk.lines : [hunkHeader(hunk), ...hunk.lines];
}

/** Splits at every run of context between changes. The run is shared by the hunks around it. */
export function splitHunk(hunk: Hunk): Hunk[] {
  if (hunk.splittableInto < 2) return [hunk];
  const contexts: string[][] = [[]];
  const changes: string[][] = [];
  let inChange = false;
  for (const line of hunk.lines) {
    const marker = line[0];
    if (marker === "\\") {
      (inChange ? changes : contexts).at(-1)!.push(line);
      continue;
    }
    const change = marker === "+" || marker === "-";
    if (change && !inChange) changes.push([]);
    if (!change && inChange) contexts.push([]);
    inChange = change;
    (change ? changes : contexts).at(-1)!.push(line);
  }
  if (contexts.length === changes.length) contexts.push([]);

  const size = (lines: string[], not: string) =>
    lines.filter((l) => l[0] !== not && l[0] !== "\\").length;
  let oldStart = hunk.oldStart;
  let newStart = hunk.newStart;
  return changes.map((change, i) => {
    const before = contexts[i]!;
    const lines = [...before, ...change, ...contexts[i + 1]!];
    const part: Hunk = {
      oldStart,
      newStart,
      oldCount: size(lines, "+"),
      newCount: size(lines, "-"),
      extra: i === 0 ? hunk.extra : "",
      lines,
      isModeChange: false,
      splittableInto: 1,
      use: "undecided",
    };
    oldStart += size(before, "+") + size(change, "+");
    newStart += size(before, "-") + size(change, "-");
    return part;
  });
}

/** Each line's number on either side, null where the side does not have it. */
export function lineNumbers(hunk: Hunk): { old: number | null; new: number | null }[] {
  let old = hunk.oldStart;
  let next = hunk.newStart;
  return hunk.lines.map((line) => ({
    old: line[0] === "-" || line[0] === " " ? old++ : null,
    new: line[0] === "+" || line[0] === " " ? next++ : null,
  }));
}
