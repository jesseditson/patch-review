import type { Input } from "./add-patch.ts";
import { type FileDiff, type Hunk, hunkHeader, lineNumbers, parseDiff } from "./diff.ts";
import { h, svg } from "./dom.ts";
import { createFinishDialog } from "./finish-review.ts";
import {
  type PullRequest,
  type ReviewData,
  fetchDescription,
  fetchReview,
  openOnGitHub,
  postComment,
  setViewed,
} from "./github.ts";
import { type Token, highlightHunk } from "./highlight.ts";
import { type LineRange, anchorOf, formatLines, parseLines } from "./line-comment.ts";
import {
  type SessionRead,
  isSkipped,
  isViewed,
  restoreDecisions,
  reviewFiles,
  viewedHunkKeys,
} from "./review-session.ts";
import { saveHunks, savedHunks } from "./store.ts";
import { newSideLines, suggestionFor } from "./suggestion.ts";
import { createTerminal } from "./terminal.ts";
import { createThemePicker } from "./theme.ts";
import { type TreeDir, buildTree, treeOrder } from "./tree.ts";

const CHEVRON = `<path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`;
const CHECK = `<path d="M3.5 8.5l3 3 6-6.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`;

/** Matches `.line` in style.css. */
const LINE_HEIGHT = 20;

const syntax = ({ text, kind }: Token) => (kind ? h("span", { class: `syn-${kind}` }, text) : text);

const KIND_MARKS: Record<FileDiff["kind"], string> = {
  added: "+",
  deleted: "−",
  renamed: "→",
  binary: "•",
  modified: "•",
};

/** What GitHub was last told about a file, and what it last accepted. */
interface Synced {
  told: boolean;
  accepted: boolean;
  write?: Promise<void>;
}

export function openReview(pr: PullRequest, onClose: () => void): HTMLElement {
  const treePane = h("nav", { class: "tree", "aria-label": "Files" });
  const fileBar = h("header", { class: "file-bar" });
  const hunkPane = h("div", { class: "hunk" }, h("p", { class: "empty" }, "Loading diff…"));
  hunkPane.tabIndex = -1;
  const terminal = createTerminal({
    onLine(text) {
      if (asked?.kind === "comment" && text.trim()) void comment(asked, text.trim());
      else send({ kind: "line", text });
    },
    onChange(text) {
      if (asked?.kind !== "lines") return;
      const lines = parseLines(asked.hunk, text);
      highlight(typeof lines === "string" ? undefined : lines);
    },
    onEscape() {
      if (asked?.kind !== "lines" && asked?.kind !== "comment") return;
      terminal.interrupt();
      send({ kind: "cancelled" });
    },
    onScrollKey: scrollHunk,
  });
  const finishButton = h(
    "button",
    { class: "toggle", type: "button", hidden: true, onclick: openFinish },
    "Finish review",
  );
  const descriptionBody = h("div", { class: "markdown" }, h("p", { class: "empty" }, "Loading description…"));
  const description = h(
    "aside",
    { class: "description", "aria-label": "Description" },
    h("header", { class: "description-bar" }, h("h2", {}, "Description"), h("span", { class: "dim" }, pr.author)),
    descriptionBody,
  );
  const descriptionToggle = h(
    "button",
    {
      class: "toggle on",
      type: "button",
      title: "Show or hide the description (⌘D)",
      "aria-pressed": "true",
      onclick: () => {
        toggleDescription();
        terminal.focus({ scroll: false });
      },
    },
    "Description",
  );

  const element = h(
    "div",
    { class: "review" },
    h(
      "header",
      { class: "bar", "data-tauri-drag-region": "" },
      h(
        "button",
        { class: "back", type: "button", title: "Back to pull requests (⌘[)", "aria-label": "Back to pull requests", onclick: close },
        svg("0 0 16 16", `<path d="M10 3.5L5.5 8l4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`, "icon"),
      ),
      h("h1", { "data-tauri-drag-region": "", title: pr.title }, pr.title),
      h("span", { class: "bar-ref", "data-tauri-drag-region": "" }, `${pr.repo} #${pr.number}`),
      h(
        "button",
        { class: "link", type: "button", title: pr.url, onclick: () => void openOnGitHub(pr.url) },
        "Open PR in GitHub",
      ),
      createThemePicker(() => terminal.focus({ scroll: false })),
      descriptionToggle,
      finishButton,
    ),
    h(
      "div",
      { class: "panes" },
      treePane,
      h("div", { class: "main" }, h("section", { class: "diff", "aria-label": "Current hunk" }, fileBar, hunkPane), terminal.element),
      description,
    ),
  );

  let data: ReviewData;
  let files: FileDiff[] = [];
  let tree: TreeDir<FileDiff>;
  let current: FileDiff | undefined;
  let currentHunk = 0;
  let asked: SessionRead | undefined;
  let posting = false;
  let session: Generator<SessionRead, void, Input>;
  let closed = false;
  let finish: ReturnType<typeof createFinishDialog> | undefined;
  /** Where the last mouse selection began, which a shift-click extends from. */
  let pickedFrom: number | undefined;
  const collapsed = new Set<string>();
  const synced = new Map<string, Synced>();

  function close() {
    if (closed) return;
    closed = true;
    finish?.close();
    window.removeEventListener("keydown", onKey);
    if (current) settle(current);
    onClose();
  }

  function scrollHunk(e: KeyboardEvent): boolean {
    if (e.metaKey || e.ctrlKey || e.altKey) return false;
    const isText = asked?.kind === "regex" || asked?.kind === "comment";
    if (isText && e.key.length === 1) return false;
    const page = hunkPane.clientHeight - 60;
    const by = {
      j: 10 * LINE_HEIGHT,
      k: -10 * LINE_HEIGHT,
      ArrowDown: 2 * LINE_HEIGHT,
      ArrowUp: -2 * LINE_HEIGHT,
      PageDown: page,
      PageUp: -page,
      " ": e.shiftKey ? -page : page,
    }[e.key];
    if (by === undefined) return false;
    hunkPane.scrollBy({ top: by });
    return true;
  }

  function onKey(e: KeyboardEvent) {
    if (e.metaKey && e.key === "[") {
      close();
    } else if (e.metaKey && e.key === "d") {
      toggleDescription();
    } else if (element.classList.contains("paging")) {
      if (e.key === "q" || e.key === "Escape") closePager();
      else if (!scrollHunk(e)) return;
    } else {
      return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  function toggleDescription() {
    description.hidden = !description.hidden;
    descriptionToggle.classList.toggle("on", !description.hidden);
    descriptionToggle.setAttribute("aria-pressed", String(!description.hidden));
  }

  async function loadDescription() {
    let html: string;
    try {
      html = await fetchDescription(pr);
    } catch (e) {
      descriptionBody.replaceChildren(h("p", { class: "empty" }, `GitHub did not send the description: ${e}`));
      return;
    }
    if (!html.trim()) {
      descriptionBody.replaceChildren(h("p", { class: "empty" }, "No description provided."));
      return;
    }
    descriptionBody.innerHTML = html;
    for (const link of descriptionBody.querySelectorAll("a[href]")) link.setAttribute("title", link.getAttribute("href")!);
  }

  /** Links would navigate the app's own window, so GitHub ones open in the browser and the rest do nothing. */
  function followLink(e: MouseEvent) {
    const link = (e.target as Element).closest?.("a[href]");
    if (!link) return;
    e.preventDefault();
    const url = (link as HTMLAnchorElement).href;
    if (url.startsWith("https://github.com/")) void openOnGitHub(url);
  }

  function openPager() {
    element.classList.add("paging");
    hunkPane.focus();
  }

  function closePager() {
    element.classList.remove("paging");
    terminal.focus();
  }

  /** Marks a file viewed on GitHub once every hunk is, and unmarks it once one is declined. */
  function settle(file: FileDiff) {
    if (isViewed(file)) tellGitHub(file.path, true);
    else if (isSkipped(file)) tellGitHub(file.path, false);
  }

  function tellGitHub(path: string, viewed: boolean) {
    const state = synced.get(path)!;
    const setTold = (told: boolean) => {
      if (state.told === told) return false;
      state.told = told;
      pr.viewedCount += told ? 1 : -1;
      return true;
    };
    if (!setTold(viewed)) return;
    const write = setViewed(pr, path, viewed);
    state.write = write;
    write.then(
      () => (state.accepted = viewed),
      (e) => {
        if (state.write === write) setTold(state.accepted);
        terminal.print(`GitHub did not mark ${path} ${viewed ? "viewed" : "unviewed"}: ${e}`, "error");
        renderTree();
      },
    );
  }

  function send(input: Input) {
    advance(session.next(input));
  }

  function advance(step: IteratorResult<SessionRead, void>) {
    if (closed) return;
    if (step.done) return close();
    const read = step.value;
    const wasDone = asked?.kind === "done";
    asked = read;
    hunkPane.classList.toggle("picking", read.kind === "lines");
    highlight(read.kind === "comment" ? read.lines : undefined);
    if (read.kind === "done") {
      if (!wasDone) {
        const left = files.filter((f) => !isViewed(f)).length;
        terminal.print(
          left ? `${files.length - left} of ${files.length} files viewed.` : `All ${files.length} files viewed.`,
          "note",
        );
        showFinished(left);
      }
      terminal.ask(`Press enter to go back to your pull requests${read.canUndo ? ", or u to undo" : ""}. `);
      if (!wasDone && !pr.isMerged) openFinish();
    } else if (read.kind === "edit") {
      editHunk(read.hunk);
    } else {
      terminal.ask(read.prompt, { multiline: read.kind === "comment" });
    }
    renderTree();
  }

  async function comment(read: Extract<SessionRead, { kind: "comment" }>, text: string) {
    const anchor = read.hunk && read.lines && anchorOf(read.hunk, read.lines);
    posting = true;
    try {
      const url = await postComment(pr, data.head, current!.path, text, anchor);
      terminal.print(`Posted ${url}`, "note");
    } catch (e) {
      terminal.print(`GitHub did not accept the comment: ${e}`, "error");
      terminal.ask(read.prompt, { multiline: true });
      terminal.fill(text);
      return;
    } finally {
      posting = false;
    }
    send({ kind: "commented" });
  }

  function openFinish() {
    if (!finish) {
      finish = createFinishDialog(pr, data.head, close);
      element.append(finish.element);
    }
    finish.open(files.filter((f) => !isViewed(f)).length);
  }

  function highlight(lines: LineRange | undefined) {
    for (const row of hunkPane.querySelectorAll<HTMLElement>("[data-index]")) {
      const index = Number(row.dataset.index);
      row.classList.toggle("picked", !!lines && index >= lines.from && index <= lines.to);
    }
  }

  function pickLines(e: MouseEvent) {
    if (asked?.kind !== "lines") return;
    const { hunk } = asked;
    const indexAt = (event: MouseEvent) => {
      const row = (event.target as Element).closest?.<HTMLElement>("[data-index]");
      return row ? Number(row.dataset.index) : undefined;
    };
    const at = indexAt(e);
    if (e.button !== 0 || at === undefined) return;
    e.preventDefault();
    if (!e.shiftKey || pickedFrom === undefined) pickedFrom = at;
    const anchor = pickedFrom;
    const pick = (to: number) =>
      terminal.fill(formatLines(hunk, { from: Math.min(anchor, to), to: Math.max(anchor, to) }));
    const extend = (event: MouseEvent) => {
      const to = indexAt(event);
      if (to !== undefined) pick(to);
    };
    pick(at);
    window.addEventListener("mousemove", extend);
    window.addEventListener("mouseup", () => window.removeEventListener("mousemove", extend), { once: true });
  }

  function jump(path: string) {
    if (posting) return;
    terminal.interrupt();
    send({ kind: "jump", path });
  }

  function renderFileBar(file: FileDiff, index: number) {
    const slash = file.path.lastIndexOf("/") + 1;
    const strip = h("div", { class: "strip" });
    if (file.hunks.length > 1) {
      file.hunks.forEach((hunk, i) => {
        strip.append(
          h("button", {
            class: `tick ${hunk.use}${i === index ? " here" : ""}`,
            type: "button",
            title: `Go to hunk ${i + 1}`,
            "aria-label": `Go to hunk ${i + 1}`,
            onclick: () => {
              if (asked?.kind === "command") terminal.submit(`g${i + 1}`);
              else if (asked?.kind === "goto") terminal.submit(String(i + 1));
            },
          }),
        );
      });
    }
    fileBar.replaceChildren(
      h(
        "h2",
        { title: file.path },
        file.kind === "renamed" && h("span", { class: "dim" }, `${file.oldPath} → `),
        h("span", { class: "dim" }, file.path.slice(0, slash)),
        file.path.slice(slash),
      ),
      strip,
      h("span", { class: "position" }, `${index + 1} of ${file.hunks.length || 1}`),
    );
  }

  function renderHunkBody(file: FileDiff, hunk: Hunk | undefined) {
    hunkPane.scrollTop = 0;
    pickedFrom = undefined;
    if (!hunk || hunk.isModeChange) {
      const message = hunk
        ? hunk.lines.join("\n")
        : file.kind === "binary"
          ? "Binary file. Open the PR in GitHub to see it."
          : file.kind === "renamed"
            ? `Renamed from ${file.oldPath} with no other changes.`
            : "Empty file.";
      hunkPane.replaceChildren(h("p", { class: "empty" }, message));
      return;
    }
    const rows = document.createDocumentFragment();
    rows.append(h("div", { class: "line range" }, h("i"), h("i"), h("code", {}, hunkHeader(hunk))));
    const numbers = lineNumbers(hunk);
    const tokens = highlightHunk(file, hunk);
    for (const [index, line] of hunk.lines.entries()) {
      const { old, new: next } = numbers[index]!;
      const marker = line[0];
      const kind = marker === "+" ? "add" : marker === "-" ? "del" : marker === "\\" ? "meta" : "same";
      rows.append(
        h(
          "div",
          { class: `line ${kind}`, "data-index": kind === "meta" ? undefined : String(index) },
          h("i", {}, String(old ?? "")),
          h("i", {}, String(next ?? "")),
          h("code", { "data-marker": kind === "meta" ? "" : marker }, ...(tokens ? tokens[index]!.map(syntax) : [line.slice(1)])),
        ),
      );
    }
    hunkPane.replaceChildren(rows);
  }

  function showFinished(left: number) {
    current = undefined;
    fileBar.replaceChildren();
    hunkPane.replaceChildren(
      h(
        "p",
        { class: "empty" },
        left
          ? `You have been through every file. ${left} ${left === 1 ? "is" : "are"} still unviewed; pick one in the tree to go back to it.`
          : "Every file is viewed.",
      ),
    );
  }

  function editHunk(hunk: Hunk) {
    const original = newSideLines(hunk);
    const finish = (applied: boolean) => {
      renderHunkBody(current!, hunk);
      send({ kind: "edited", applied });
    };
    if (!original.length) {
      terminal.print("This hunk leaves no lines to suggest an edit to.", "error");
      return finish(false);
    }
    const editor = h("textarea", { "aria-label": "Edited hunk" });
    editor.value = original.join("\n");
    editor.spellcheck = false;
    const post = h("button", { class: "primary", type: "button", onclick: () => void submit() }, "Post suggestion");
    const submit = async () => {
      const suggestion = suggestionFor(hunk, editor.value);
      if (!suggestion) {
        terminal.print("Nothing changed, so nothing was posted.", "note");
        return finish(false);
      }
      post.disabled = true;
      try {
        const url = await postComment(pr, data.head, current!.path, suggestion.body, suggestion.anchor);
        terminal.print(`Posted ${url}`, "note");
        if (!closed) finish(true);
      } catch (e) {
        post.disabled = false;
        terminal.print(`GitHub did not accept the suggestion: ${e}`, "error");
      }
    };
    editor.addEventListener("keydown", (e) => {
      if (e.key === "Escape") finish(false);
      else if (e.metaKey && e.key === "Enter") void submit();
      else return;
      e.preventDefault();
    });
    hunkPane.replaceChildren(
      h(
        "div",
        { class: "editor" },
        editor,
        h(
          "div",
          { class: "editor-actions" },
          h("span", { class: "dim" }, "Posts publicly on the PR as a suggested change."),
          h("button", { class: "toggle", type: "button", onclick: () => finish(false) }, "Cancel"),
          post,
        ),
      ),
    );
    editor.focus();
  }

  function treeFile(name: string, file: FileDiff, depth: number): HTMLElement {
    const viewed = isViewed(file);
    const seen = file.hunks.filter((hunk) => hunk.use === "use").length;
    const changedSince = data.viewed.get(file.path) === "DISMISSED" && !viewed;
    const row = h(
      "button",
      {
        class: `tree-row file${viewed ? " viewed" : ""}`,
        type: "button",
        title: changedSince ? `${file.path}\nChanged since you viewed it` : file.path,
        "aria-current": file === current ? "true" : undefined,
        onclick: () => jump(file.path),
      },
      h("span", { class: `mark ${file.kind}`, title: file.kind }, KIND_MARKS[file.kind]),
      h("span", { class: "tree-name" }, name),
      viewed
        ? svg("0 0 16 16", CHECK, "icon check")
        : seen > 0
          ? h("span", { class: "tree-count" }, `${seen}/${file.hunks.length}`)
          : changedSince && h("span", { class: "tree-count" }, "changed"),
    );
    row.style.setProperty("--depth", String(depth));
    return row;
  }

  function treeRows(dir: TreeDir<FileDiff>, depth: number): HTMLElement[] {
    return [
      ...dir.dirs.flatMap((child) => {
        const isCollapsed = collapsed.has(child.path);
        const row = h(
          "button",
          {
            class: "tree-row dir",
            type: "button",
            title: child.path,
            "aria-expanded": String(!isCollapsed),
            onclick: () => {
              if (isCollapsed) collapsed.delete(child.path);
              else collapsed.add(child.path);
              renderTree();
              terminal.focus({ scroll: false });
            },
          },
          svg("0 0 16 16", CHEVRON, "chevron"),
          h("span", { class: "tree-name" }, child.name),
        );
        row.style.setProperty("--depth", String(depth));
        return isCollapsed ? [row] : [row, ...treeRows(child, depth + 1)];
      }),
      ...dir.files.map(({ name, file }) => treeFile(name, file, depth)),
    ];
  }

  function renderTree() {
    const viewed = files.filter(isViewed).length;
    const scroll = treePane.scrollTop;
    treePane.replaceChildren(
      h("p", { class: "tree-summary" }, `${viewed} of ${files.length} viewed`),
      ...treeRows(tree, 0),
    );
    treePane.scrollTop = scroll;
    treePane.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" });
  }

  async function load() {
    try {
      data = await fetchReview(pr);
      if (closed) return;
      tree = buildTree(parseDiff(data.diff));
      files = treeOrder(tree);
    } catch (e) {
      hunkPane.replaceChildren(
        h(
          "div",
          { class: "notice", role: "alert" },
          h("p", {}, String(e)),
          h("button", { class: "toggle", type: "button", onclick: () => void load() }, "Try again"),
        ),
      );
      return;
    }
    finishButton.hidden = pr.isMerged;
    for (const file of files) {
      const viewedState = data.viewed.get(file.path) ?? "UNVIEWED";
      const viewed = viewedState === "VIEWED";
      synced.set(file.path, { told: viewed, accepted: viewed });
      restoreDecisions(file, viewedState, savedHunks(pr.id, file.path));
      if (isViewed(file)) settle(file);
    }
    session = reviewFiles(files, {
      fileHeader(file) {
        current = file;
        for (const path of collapsed) if (file.path.startsWith(path)) collapsed.delete(path);
        for (const line of file.header) terminal.print(line, "header");
        if (!file.hunks.length) {
          renderFileBar(file, 0);
          renderHunkBody(file, undefined);
        }
      },
      hunk(file, index, usePager) {
        currentHunk = index;
        const hunk = file.hunks[index]!;
        renderFileBar(file, index);
        renderHunkBody(file, hunk);
        if (hunk.isModeChange) for (const line of hunk.lines) terminal.print(line, "header");
        else terminal.print(hunkHeader(hunk), "range");
        if (usePager) openPager();
      },
      text: (line) => terminal.print(line),
      error: (line) => terminal.print(line, "error"),
      decided(file) {
        saveHunks(pr.id, file.path, viewedHunkKeys(file));
        renderFileBar(file, currentHunk);
      },
      left: settle,
      undone(file) {
        saveHunks(pr.id, file.path, viewedHunkKeys(file));
        tellGitHub(file.path, isViewed(file));
      },
    });
    advance(session.next());
  }

  window.addEventListener("keydown", onKey);
  hunkPane.addEventListener("mousedown", pickLines);
  descriptionBody.addEventListener("click", followLink);
  element.addEventListener("mouseup", (e) => {
    const onControl = (e.target as Element).closest("button, textarea, input, dialog");
    const inPager = element.classList.contains("paging");
    if (!onControl && !inPager && !getSelection()?.toString()) terminal.focus({ scroll: false });
  });
  void load();
  void loadDescription();
  return element;
}
