import { h, svg } from "./dom.ts";
import { saveState, state } from "./store.ts";

/** A button that opens a checklist of repositories. Nothing checked means all of them. */
export function createRepoFilter(onChange: () => void) {
  const menu = h("div", { class: "menu", popover: "auto", role: "group", "aria-label": "Repositories" });
  const label = h("span");
  const button = h(
    "button",
    { class: "toggle", type: "button" },
    label,
    svg(
      "0 0 16 16",
      `<path d="M5 6.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
      "icon",
    ),
  );
  button.popoverTargetElement = menu;
  let openCounts = new Map<string, number>();

  function change(repos: string[]) {
    state.repos = repos;
    saveState();
    render();
    onChange();
  }

  function option(repo: string): HTMLElement {
    const box = h("input", { type: "checkbox" });
    box.checked = state.repos.includes(repo);
    box.addEventListener("change", () =>
      change(box.checked ? [...state.repos, repo] : state.repos.filter((r) => r !== repo)),
    );
    const slash = repo.indexOf("/") + 1;
    return h(
      "label",
      { class: "menu-row", title: repo },
      box,
      h("span", { class: "menu-name" }, h("span", { class: "dim" }, repo.slice(0, slash)), repo.slice(slash)),
      h("span", { class: "count" }, openCounts.has(repo) ? `${openCounts.get(repo)} open` : ""),
    );
  }

  function render() {
    const { repos } = state;
    label.textContent =
      repos.length === 0 ? "All repos" : repos.length === 1 ? repos[0]!.split("/")[1]! : `${repos.length} repos`;
    button.classList.toggle("on", repos.length > 0);

    const all = h("input", { type: "checkbox" });
    all.checked = !repos.length;
    all.addEventListener("change", () => change([]));
    const focused = [...menu.querySelectorAll("input")].indexOf(document.activeElement as HTMLInputElement);
    const scroll = menu.scrollTop;
    menu.replaceChildren(
      h("label", { class: "menu-row all" }, all, h("span", { class: "menu-name" }, "All repos")),
      ...[...openCounts.keys()].map(option),
      ...mergedOnly().map(option),
    );
    menu.scrollTop = scroll;
    if (focused >= 0) menu.querySelectorAll("input")[focused]?.focus({ preventScroll: true });
  }

  let mergedRepos: string[] = [];
  const mergedOnly = () =>
    [...new Set([...mergedRepos, ...state.repos])].filter((repo) => !openCounts.has(repo)).sort();

  return {
    element: h("div", { class: "filter" }, button, menu),
    render,
    /** Repositories with open pull requests come first, busiest at the top. */
    setOpen(repos: string[]) {
      const counts = new Map<string, number>();
      for (const repo of repos) counts.set(repo, (counts.get(repo) ?? 0) + 1);
      openCounts = new Map([...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)));
      render();
    },
    setMerged(repos: string[]) {
      mergedRepos = repos;
      render();
    },
  };
}
