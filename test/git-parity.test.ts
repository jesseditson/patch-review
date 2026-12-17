import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { type Output, type Wording, patchFile } from "../src/add-patch.ts";
import { parseDiff, renderHunk } from "../src/diff.ts";

const GIT_WORDING: Wording = {
  prompt: {
    hunk: "Stage this hunk",
    mode: "Stage mode change",
    added: "Stage addition",
    deleted: "Stage deletion",
    renamed: "",
    binary: "",
  },
  help: {
    y: "stage this hunk",
    n: "do not stage this hunk",
    q: "quit; do not stage this hunk or any of the remaining ones",
    a: "stage this hunk and all later hunks in the file",
    d: "do not stage this hunk or any of the later hunks in the file",
    e: "manually edit the current hunk",
  },
  mode: "git",
};

const dir = mkdtempSync(join(tmpdir(), "parity-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null", LC_ALL: "C" };
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: dir, env, encoding: "utf8", maxBuffer: 1 << 28 });

function random(seed: number) {
  return () => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
  };
}

function engineTranscript(diff: string, answers: string[]): string {
  let transcript = "";
  const out: Output = {
    // Git counts a deletion's header as part of its hunk, so reprinting one repeats both.
    fileHeader: (file) =>
      (transcript += (file.kind === "deleted" ? file.header.slice(0, 1) : file.header).join("\n") + "\n"),
    hunk: (file, i) => {
      const header = file.kind === "deleted" ? file.header.slice(1) : [];
      transcript += [...header, ...renderHunk(file.hunks[i]!)].join("\n") + "\n";
    },
    text: (line) => (transcript += line + "\n"),
    error: (line) => (transcript += line + "\n"),
    decided: () => {},
  };
  const queue = [...answers];
  for (const file of parseDiff(diff)) {
    const run = patchFile(file, GIT_WORDING, out);
    let step = run.next();
    while (!step.done) {
      const read = step.value;
      assert(read.kind !== "edit");
      transcript += read.prompt;
      const text = queue.shift();
      if (text === undefined) return transcript;
      step = run.next({ kind: "line", text });
    }
    transcript += "\n";
    if (step.value.kind === "quit") break;
  }
  return transcript;
}

const SEEDS = Number(process.env.SEEDS ?? 40);

const COMMANDS = [
  ..."ynynynjJkKjJkKsssssadpP?",
  "g1", "g 2", "g99", "g x", "g", "/line 4", "/nothing like this", "/", "x", "yy", "", "Y", "N", "q",
];

test("transcripts match git add -p for random edits and keystrokes", () => {
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "t");
  for (let seed = 1; seed <= SEEDS; seed++) {
    const r = random(seed * 7919);
    const pick = (n: number) => Math.floor(r() * n);
    for (const name of ["a.txt", "b file.txt", "é.txt", "gone.txt"]) {
      const before = Array.from({ length: 10 + pick(80) }, (_, i) =>
        i % 9 === 0 ? `function f${i}() {` : `  line ${i}`,
      );
      writeFileSync(join(dir, name), before.join("\n") + (pick(3) ? "\n" : ""));
      chmodSync(join(dir, name), 0o644);
    }
    git("add", "-A");
    git("commit", "-q", "--allow-empty", "-m", "before");
    for (const name of ["a.txt", "b file.txt", "é.txt"]) {
      const text = git("show", `HEAD:${name}`).split("\n");
      for (let edits = pick(12); edits > 0; edits--) {
        const at = pick(text.length);
        const action = pick(3);
        if (action === 0) text.splice(at, 1 + pick(3));
        else if (action === 1) text.splice(at, 0, `added ${edits}`);
        else text[at] = `changed ${edits}`;
      }
      writeFileSync(join(dir, name), text.join("\n"));
      if (!pick(4)) chmodSync(join(dir, name), 0o755);
    }
    if (pick(2)) rmSync(join(dir, "gone.txt"));
    if (pick(2)) {
      writeFileSync(join(dir, "new.txt"), "one\ntwo\n".repeat(pick(3)));
      git("add", "-N", "new.txt");
    }

    // Enough quits to leave any nested prompt, so git never reads past the end of its input.
    // A bare `/` always gets a multi-character pattern: git also matches a one-letter pattern
    // against the list of keys left in its buffer, which is a git bug.
    const answers = [
      ...Array.from({ length: 5 + pick(40) }, () => COMMANDS[pick(COMMANDS.length)]!).flatMap(
        (answer) => (answer === "/" ? ["/", `line ${pick(9)}`] : [answer]),
      ),
      ..."qqq",
    ];
    const diff = git("diff");
    const real = spawnSync("git", ["-c", "core.pager=cat", "-c", "interactive.singleKey=false", "add", "-p"], {
      cwd: dir,
      env,
      input: answers.map((a) => a + "\n").join(""),
      encoding: "utf8",
    });
    if (diff) {
      assert.equal(
        engineTranscript(diff, answers),
        real.stdout,
        `seed ${seed}: ${JSON.stringify(answers)}`,
      );
    }
    git("reset", "-q", "--hard");
    rmSync(join(dir, "new.txt"), { force: true });
  }
});
