import { h, svg } from "./dom.ts";
import { type PullRequest, fetchMerged, fetchMergedRepos, fetchOpen } from "./github.ts";
import { createRepoFilter } from "./repo-filter.ts";
import { type Stack, groupIntoStacks } from "./stacks.ts";
import { forgetPullRequests, saveState, state } from "./store.ts";
import { createThemePicker } from "./theme.ts";

const CACHE_KEY = "open-pull-requests";
const REFRESH_AFTER_MS = 60_000;

type Stage = "progress" | "todo" | "reviewed" | "done";

const STAGES: { stage: Stage; label: string }[] = [
  { stage: "progress", label: "In progress" },
  { stage: "todo", label: "To do" },
  { stage: "reviewed", label: "Reviewed" },
  { stage: "done", label: "Done" },
];

function stageOf(pr: PullRequest): Stage {
  if (pr.isMerged) return "done";
  if (pr.fileCount > 0 && pr.viewedCount >= pr.fileCount) return "reviewed";
  return pr.viewedCount > 0 || state.hunks[pr.id] ? "progress" : "todo";
}

/** The earliest stage of any pull request in the stack, so one with work left is not filed as reviewed. */
function stackStage({ root, dependents }: Stack): Stage {
  const stages = new Set([root, ...dependents].map(stageOf));
  return STAGES.find(({ stage }) => stages.has(stage))!.stage;
}

const UNITS: [number, string][] = [
  [365 * 86400, "y"],
  [30 * 86400, "mo"],
  [86400, "d"],
  [3600, "h"],
  [60, "m"],
];

function age(iso: string): string {
  const seconds = (Date.now() - Date.parse(iso)) / 1000;
  const unit = UNITS.find(([size]) => seconds >= size);
  return unit ? `${Math.floor(seconds / unit[0])}${unit[1]}` : "now";
}

function stageIcon(stage: Stage, fraction = 0): SVGSVGElement {
  if (stage === "done" || stage === "reviewed") {
    return svg(
      "0 0 16 16",
      `<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M5 8.2l2.1 2.1L11 6.2" fill="none" stroke="var(--bg)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
      `stage ${stage}`,
    );
  }
  const pie = 2 * Math.PI * 2;
  const filled = stage === "progress" ? Math.max(0.08, fraction) * pie : 0;
  return svg(
    "0 0 16 16",
    `<circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.6"/><circle cx="8" cy="8" r="2" fill="none" stroke="currentColor" stroke-width="4" stroke-dasharray="${filled} ${pie}" transform="rotate(-90 8 8)"/>`,
    `stage ${stage}`,
  );
}

const chevron = () =>
  svg(
    "0 0 16 16",
    `<path d="M6 4l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
    "chevron",
  );

function cachedOpen(): PullRequest[] | null {
  try {
    return JSON.parse(localStorage.getItem(CACHE_KEY) ?? "null");
  } catch {
    return null;
  }
}

export function createListView(open: (pr: PullRequest) => void) {
  let openPrs = cachedOpen();
  let merged: PullRequest[] = [];
  let mergedTotal = 0;
  let mergedCursor: string | null = null;
  let error = "";
  let loading = false;
  let loadedAt = 0;
  let mergedRequest = 0;
  const expandedStacks = new Set<string>();

  const repoFilter = createRepoFilter(() => {
    render();
    void loadMerged().catch(fail);
  });
  if (openPrs) repoFilter.setOpen(openPrs.map((pr) => pr.repo));
  repoFilter.render();

  const body = h("main", { class: "sections" });
  const drafts = h("button", { class: "toggle", type: "button", onclick: toggleDrafts });
  const refreshButton = h(
    "button",
    { class: "icon-button", type: "button", title: "Refresh (⌘R)", "aria-label": "Refresh", onclick: () => void refresh() },
    svg(
      "0 0 16 16",
      `<path d="M13 8a5 5 0 1 1-1.5-3.6M13 2.5v2.8h-2.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
      "icon",
    ),
  );
  const element = h(
    "div",
    { class: "list" },
    h(
      "header",
      { class: "bar", "data-tauri-drag-region": "" },
      h("h1", { "data-tauri-drag-region": "" }, "Pull requests"),
      h("div", { class: "bar-actions" }, refreshButton, createThemePicker(), repoFilter.element, drafts),
    ),
    body,
  );

  function toggleDrafts() {
    state.hideDrafts = !state.hideDrafts;
    saveState();
    render();
  }

  function row(pr: PullRequest, { dependents = 0, dependent = false } = {}): HTMLElement {
    const stage = stageOf(pr);
    const files = `${pr.fileCount} ${pr.fileCount === 1 ? "file" : "files"}`;
    return h(
      "button",
      {
        class: dependent ? "row dependent" : dependents ? "row stack-root" : "row",
        type: "button",
        "data-pr": pr.id,
        onclick: () => open(pr),
      },
      stageIcon(stage, pr.fileCount ? pr.viewedCount / pr.fileCount : 0),
      h("span", { class: "row-ref" }, dependent ? `#${pr.number}` : `${pr.repo.split("/")[1]} #${pr.number}`),
      h("span", { class: "row-title", title: pr.title }, pr.title),
      dependents > 0 && h("span", { class: "tag" }, `${dependents} stacked`),
      pr.isDraft && h("span", { class: "tag" }, "Draft"),
      !pr.isMine && h("span", { class: "row-author" }, pr.author),
      h("span", { class: "row-files" }, stage === "progress" ? `${pr.viewedCount} of ${files}` : files),
      h(
        "span",
        { class: "row-size" },
        h("span", { class: "added" }, `+${pr.additions}`),
        h("span", { class: "deleted" }, `−${pr.deletions}`),
      ),
      h("time", { class: "row-age", title: new Date(pr.updatedAt).toLocaleString() }, age(pr.updatedAt)),
    );
  }

  function setExpanded(rootId: string, expand: boolean) {
    if (expand) expandedStacks.add(rootId);
    else expandedStacks.delete(rootId);
    render();
  }

  function stackEntry({ root, dependents }: Stack): HTMLElement {
    if (!dependents.length) return row(root);
    const expanded = expandedStacks.has(root.id);
    const count = `${dependents.length} stacked pull ${dependents.length === 1 ? "request" : "requests"}`;
    const label = `${expanded ? "Hide" : "Show"} ${count}`;
    return h(
      "div",
      { class: expanded ? "stack expanded" : "stack", "data-root": root.id },
      h(
        "button",
        {
          class: "stack-toggle",
          type: "button",
          title: label,
          "aria-label": label,
          "aria-expanded": String(expanded),
          onclick: () => setExpanded(root.id, !expanded),
        },
        chevron(),
      ),
      row(root, { dependents: dependents.length }),
      ...(expanded ? dependents.map((pr) => row(pr, { dependent: true })) : []),
    );
  }

  function section(stage: Stage, label: string, count: number, entries: HTMLElement[]): HTMLElement {
    const isDone = stage === "done";
    const collapsed = isDone && !state.showDone;
    const heading = [stageIcon(stage, 0.5), label, h("span", { class: "count" }, String(count))];
    return h(
      "section",
      {},
      h(
        "h2",
        {},
        isDone
          ? h(
              "button",
              {
                class: "disclosure",
                type: "button",
                "aria-expanded": String(!collapsed),
                onclick: () => {
                  state.showDone = collapsed;
                  saveState();
                  render();
                },
              },
              ...heading,
              chevron(),
            )
          : h("span", { class: "disclosure" }, ...heading),
      ),
      ...(collapsed ? [] : entries),
      !collapsed &&
        isDone &&
        mergedCursor !== null &&
        h("button", { class: "more", type: "button", onclick: () => void showMore() }, "Show more"),
    );
  }

  function render() {
    drafts.textContent = state.hideDrafts ? "Show drafts" : "Hide drafts";
    refreshButton.classList.toggle("spinning", loading);
    const focused = document.activeElement?.closest(".list")
      ? [...element.querySelectorAll("button")].indexOf(document.activeElement as HTMLButtonElement)
      : -1;

    const parts: HTMLElement[] = [];
    if (error) {
      parts.push(
        h(
          "div",
          { class: "notice", role: "alert" },
          h("p", {}, error),
          h("button", { class: "toggle", type: "button", onclick: () => void refresh() }, "Try again"),
        ),
      );
    }
    if (openPrs) {
      const inScope = (pr: PullRequest) => !state.repos.length || state.repos.includes(pr.repo);
      const visible = openPrs.filter((pr) => inScope(pr) && !(state.hideDrafts && pr.isDraft));
      const stacks = groupIntoStacks(visible);
      for (const { stage, label } of STAGES) {
        if (stage === "done") {
          const prs = merged.filter(inScope);
          if (prs.length) parts.push(section(stage, label, mergedTotal, prs.map((pr) => row(pr))));
          continue;
        }
        const filed = stacks.filter((s) => stackStage(s) === stage);
        const count = filed.reduce((n, s) => n + 1 + s.dependents.length, 0);
        if (filed.length) parts.push(section(stage, label, count, filed.map(stackEntry)));
      }
      if (!parts.length) {
        const where = state.repos.length ? " in the selected repos" : "";
        parts.push(h("p", { class: "empty" }, `No pull requests created by or assigned to you${where}.`));
      }
    } else if (!error) {
      parts.push(h("p", { class: "empty" }, "Loading pull requests…"));
    }
    body.replaceChildren(...parts);
    if (focused >= 0) element.querySelectorAll("button")[focused]?.focus();
  }

  function fail(e: unknown) {
    error = String(e);
    render();
  }

  async function loadMerged() {
    const request = ++mergedRequest;
    const page = await fetchMerged(state.repos, null);
    if (request !== mergedRequest) return;
    merged = page.prs;
    mergedTotal = page.total;
    mergedCursor = page.cursor;
    forgetPullRequests(merged.map((pr) => pr.id));
    render();
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    error = "";
    render();
    try {
      const [prs, mergedRepos] = await Promise.all([fetchOpen(), fetchMergedRepos(), loadMerged()]);
      openPrs = prs;
      loadedAt = Date.now();
      localStorage.setItem(CACHE_KEY, JSON.stringify(prs));
      repoFilter.setOpen(prs.map((pr) => pr.repo));
      repoFilter.setMerged(mergedRepos);
    } catch (e) {
      error = String(e);
    }
    loading = false;
    render();
  }

  async function showMore() {
    const request = ++mergedRequest;
    try {
      const page = await fetchMerged(state.repos, mergedCursor);
      if (request !== mergedRequest) return;
      merged = [...merged, ...page.prs];
      mergedCursor = page.cursor;
      render();
    } catch (e) {
      fail(e);
    }
  }

  function moveFocus(step: number) {
    const rows = [...body.querySelectorAll<HTMLButtonElement>(".row")];
    const at = rows.indexOf(document.activeElement as HTMLButtonElement);
    const to = at < 0 ? (step > 0 ? 0 : rows.length - 1) : at + step;
    rows[to]?.focus();
  }

  function expandFocused(expand: boolean) {
    const rootId = document.activeElement?.closest<HTMLElement>(".stack")?.dataset.root;
    if (!rootId || expandedStacks.has(rootId) === expand) return;
    setExpanded(rootId, expand);
    body.querySelector<HTMLElement>(`.row[data-pr="${CSS.escape(rootId)}"]`)?.focus();
  }

  window.addEventListener("focus", () => {
    if (element.isConnected && Date.now() - loadedAt > REFRESH_AFTER_MS) void refresh();
  });
  window.addEventListener("keydown", (e) => {
    if (!element.isConnected || (e.target as Element).closest(".menu")) return;
    if (e.metaKey && e.key === "r") void refresh();
    else if (e.metaKey || e.ctrlKey || e.altKey) return;
    else if (e.key === "ArrowDown" || e.key === "j") moveFocus(1);
    else if (e.key === "ArrowUp" || e.key === "k") moveFocus(-1);
    else if (e.key === "ArrowRight" || e.key === "l") expandFocused(true);
    else if (e.key === "ArrowLeft" || e.key === "h") expandFocused(false);
    else return;
    e.preventDefault();
  });

  return {
    element,
    shown() {
      render();
      void refresh();
    },
  };
}
