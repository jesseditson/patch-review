import { type Approval, nextApproval } from "./approval.ts";
import { type Child, h, svg } from "./dom.ts";
import {
  type MergeInfo,
  type MergeMethod,
  type PullRequest,
  approve as approveOnGitHub,
  deletableHeadRef,
  deleteRef,
  fetchMergeInfo,
  finishReview,
  mergePullRequest,
  openOnGitHub,
  unreviewedBelow,
} from "./github.ts";

const METHODS: Record<MergeMethod, { label: string; action: string; confirm: string; describe(commits: string): string }> = {
  MERGE: {
    label: "Create a merge commit",
    action: "Merge pull request",
    confirm: "Confirm merge",
    describe: () => "All commits from this branch will be added to the base branch via a merge commit.",
  },
  SQUASH: {
    label: "Squash and merge",
    action: "Squash and merge",
    confirm: "Confirm squash and merge",
    describe: (commits) => `The ${commits} from this branch will be combined into one commit in the base branch.`,
  },
  REBASE: {
    label: "Rebase and merge",
    action: "Rebase and merge",
    confirm: "Confirm rebase and merge",
    describe: (commits) => `The ${commits} from this branch will be rebased and added to the base branch.`,
  },
};

const ICONS = {
  ok: `<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M5 8.2l2.1 2.1L11 6.2" fill="none" stroke="var(--bg)" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`,
  warn: `<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M8 4.6v4.1" stroke="var(--bg)" stroke-width="1.7" stroke-linecap="round"/><circle cx="8" cy="11.3" r="1" fill="var(--bg)"/>`,
  bad: `<circle cx="8" cy="8" r="7" fill="currentColor"/><path d="M5.7 5.7l4.6 4.6M10.3 5.7l-4.6 4.6" stroke="var(--bg)" stroke-width="1.6" stroke-linecap="round"/>`,
  wait: `<circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.6" stroke-dasharray="3 2.4"/>`,
  merged: `<g fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="4.5" cy="3.5" r="1.7"/><circle cx="4.5" cy="12.5" r="1.7"/><circle cx="11.5" cy="9" r="1.7"/><path d="M4.5 5.2v5.6M4.5 5.2c0 2.6 2 3.8 5.3 3.8"/></g>`,
};
type Tone = keyof typeof ICONS;

const CHECK = `<path d="M3.5 8.5l3 3 6-6.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/>`;
const CLOSE = `<path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>`;
const CARET = `<path d="M5 6.5l3 3 3-3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>`;

const icon = (tone: Tone) => svg("0 0 16 16", ICONS[tone], `icon tone-${tone}`);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

interface Status {
  tone: Tone;
  title: string;
  detail: string;
  mergeable: boolean;
}

function mergeStatus(info: MergeInfo, repo: string): Status {
  const base = info.baseRefName;
  if (!info.canMerge) {
    return { tone: "bad", title: "You can't merge this pull request", detail: `Merging needs write access to ${repo}.`, mergeable: false };
  }
  if (info.isDraft) {
    return { tone: "bad", title: "This pull request is still a work in progress", detail: "Draft pull requests cannot be merged.", mergeable: false };
  }
  if (info.isInMergeQueue) {
    return { tone: "ok", title: "Queued to merge", detail: `This pull request is in the ${base} merge queue.`, mergeable: false };
  }
  const unreviewed = info.unreviewedBelow;
  if (unreviewed.length) {
    const list = new Intl.ListFormat("en").format(unreviewed.map((p) => `#${p.number}`));
    const one = unreviewed.length === 1;
    return {
      tone: "bad",
      title: "Pull requests below this one haven't been reviewed",
      detail: `Merging this would also merge ${list}, which ${one ? "hasn't" : "haven't"} been approved or had every file viewed.`,
      mergeable: false,
    };
  }
  switch (info.mergeState) {
    case "DIRTY":
      return { tone: "bad", title: "This branch has conflicts that must be resolved", detail: `Resolve the conflicts with ${base}, then review the result.`, mergeable: false };
    case "BLOCKED":
      return info.canMergeAsAdmin
        ? { tone: "warn", title: "Merging is blocked", detail: "Requirements for merging aren't met, but you can merge as an administrator.", mergeable: true }
        : { tone: "bad", title: "Merging is blocked", detail: `The requirements for merging into ${base} aren't met.`, mergeable: false };
    case "BEHIND":
      return { tone: "warn", title: "This branch is out-of-date with the base branch", detail: `GitHub may refuse the merge until the latest changes from ${base} are merged in.`, mergeable: true };
    case "UNSTABLE":
      return { tone: "warn", title: "Some checks were not successful", detail: "Merging can still be performed.", mergeable: true };
    case "UNKNOWN":
      return { tone: "wait", title: "Checking for the ability to merge automatically…", detail: "", mergeable: false };
    default:
      return { tone: "ok", title: "This branch has no conflicts with the base branch", detail: "Merging can be performed automatically.", mergeable: true };
  }
}

function preferredMethod(info: MergeInfo): MergeMethod {
  if (info.allowed[info.defaultMethod]) return info.defaultMethod;
  return (["MERGE", "SQUASH", "REBASE"] as const).find((m) => info.allowed[m]) ?? info.defaultMethod;
}

type PostedApproval = Pick<Approval, "by" | "url">;

type Step =
  | { kind: "choose" }
  | { kind: "reject" }
  | { kind: "merge"; approval: PostedApproval }
  | { kind: "done"; tone: Tone; title: string; url?: string; merged?: boolean };

/** Approves or requests changes, as a review when the viewer may review and a comment otherwise, then offers to merge. */
export function createFinishDialog(pr: PullRequest, head: string, leave: () => void) {
  const dialog = h("dialog", { class: "finish", "aria-label": `Finish reviewing ${pr.repo} #${pr.number}` });
  dialog.tabIndex = -1;

  let info: MergeInfo | undefined;
  let loadError = "";
  let step: Step = { kind: "choose" };
  let unviewed = 0;
  let busy = false;
  let error = "";
  let feedback = "";
  let method: MergeMethod | undefined;
  let showMethods = false;
  let confirming = false;
  let headline = "";
  let body = "";
  let checks = 0;
  let poll: ReturnType<typeof setTimeout> | undefined;
  let branchRef: string | null = null;
  let branchDeleted = false;
  let focusKey: string | undefined;

  dialog.addEventListener("cancel", (e) => {
    if (busy) e.preventDefault();
  });
  dialog.addEventListener("close", () => clearTimeout(poll));

  async function load() {
    clearTimeout(poll);
    try {
      info = await fetchMergeInfo(pr, head);
      loadError = "";
      if (!method || !info.allowed[method]) method = preferredMethod(info);
    } catch (e) {
      loadError = String(e);
    }
    if (info?.mergeState === "UNKNOWN" && dialog.open && checks++ < 10) poll = setTimeout(load, 1500);
    render();
  }

  async function run(work: () => Promise<void>) {
    busy = true;
    error = "";
    render();
    try {
      await work();
    } catch (e) {
      error = String(e);
    }
    busy = false;
    render();
  }

  const approve = () =>
    run(async () => {
      step = { kind: "merge", approval: await approveOnGitHub(pr, head, info!.canReview) };
      focusKey = "merge";
      info!.mergeState = "UNKNOWN";
      checks = 0;
      void load();
    });

  const requestChanges = () => {
    const text = feedback.trim();
    if (!text) return;
    return run(async () => {
      const asReview = info!.canReview;
      const url = await finishReview(pr, head, asReview, "REQUEST_CHANGES", text);
      feedback = "";
      step = { kind: "done", tone: "bad", title: asReview ? "You requested changes." : "You posted your feedback as a comment.", url };
      focusKey = "leave";
    });
  };

  const merge = () =>
    run(async () => {
      const merging = info!;
      merging.unreviewedBelow = await unreviewedBelow(pr);
      if (merging.unreviewedBelow.length) {
        confirming = false;
        return;
      }
      const result = merging.usesMergeQueue
        ? await mergePullRequest(pr, head, "QUEUE")
        : await mergePullRequest(pr, head, method!, method === "REBASE" ? undefined : { headline, body });
      if (result === "enqueued") {
        step = { kind: "done", tone: "merged", title: `Added to the ${merging.baseRefName} merge queue.` };
      } else {
        pr.isMerged = true;
        step = { kind: "done", tone: "merged", title: "Pull request successfully merged and closed", merged: true };
        if (!merging.deletesBranchOnMerge) branchRef = await deletableHeadRef(pr).catch(() => null);
      }
      focusKey = "leave";
    });

  const deleteBranch = () =>
    run(async () => {
      await deleteRef(branchRef!);
      branchDeleted = true;
      focusKey = "leave";
    });

  function startConfirm() {
    confirming = true;
    showMethods = false;
    if (method === "MERGE" || method === "SQUASH") ({ headline, body } = info!.message[method]);
    focusKey = method === "REBASE" || info!.usesMergeQueue ? "confirm" : "headline";
    render();
  }

  function onCommandEnter(e: KeyboardEvent, submit: () => void) {
    if (!(e.metaKey && e.key === "Enter")) return;
    e.preventDefault();
    submit();
  }

  function header(): HTMLElement {
    const merging = step.kind === "merge" || (step.kind === "done" && step.tone === "merged");
    return h(
      "header",
      { class: "finish-head" },
      h("h2", {}, merging ? "Merge pull request" : "Finish your review"),
      h("span", { class: "dim" }, `${pr.repo} #${pr.number}`),
      h(
        "button",
        { class: "icon-button", type: "button", title: "Close (esc)", "aria-label": "Close", disabled: busy, onclick: () => dialog.close() },
        svg("0 0 16 16", CLOSE, "icon"),
      ),
    );
  }

  function approvalNote(approval: PostedApproval, isCurrent: boolean): HTMLElement {
    const text = !isCurrent
      ? "You approved a different version of these changes."
      : approval.by === "review"
        ? "You approved these changes."
        : "You posted an approval comment.";
    return h(
      "p",
      { class: "approved" },
      isCurrent && icon("ok"),
      text,
      h("button", { class: "link", type: "button", title: approval.url, onclick: () => void openOnGitHub(approval.url) }, "View on GitHub"),
    );
  }

  function chooseStep(info: MergeInfo): Child[] {
    const { approval } = info.prior;
    const next = nextApproval(info.prior, info.canReview);
    const why =
      next.kind !== "comment"
        ? ""
        : pr.isMine
          ? "GitHub doesn't let you review your own pull request, so this posts a comment."
          : "You aren't assigned to this pull request, so this posts a comment instead of a review.";
    const verdict = (key: string, label: string, detail: string, tone: Tone, onclick: () => void) =>
      h(
        "button",
        { class: `verdict ${key}`, type: "button", disabled: busy, "data-key": key, onclick },
        h("strong", {}, icon(tone), label),
        h("span", { class: "dim" }, detail),
      );
    const approveVerdict = () => {
      if (next.kind !== "keep") {
        const detail = {
          review: "Approve merging these changes.",
          update: "Update your approval comment to cover these changes.",
          comment: "Post a comment saying you approve.",
        }[next.kind];
        return verdict("approve", "Approve", detail, "ok", () => void approve());
      }
      return verdict("approve", "Continue to merge", "Your approval already covers these changes.", "ok", () => {
        step = { kind: "merge", approval: next.approval };
        focusKey = "merge";
        render();
      });
    };
    return [
      approval && approvalNote(approval, approval.isCurrent),
      why && h("p", { class: "dim" }, why),
      unviewed > 0 && h("p", { class: "tone-warn" }, `${plural(unviewed, "file")} still unviewed.`),
      h(
        "div",
        { class: "verdicts" },
        approveVerdict(),
        verdict(
          "reject",
          "Request changes",
          info.canReview ? "Submit feedback that must be addressed before merging." : "Post your feedback as a comment.",
          "bad",
          () => {
            step = { kind: "reject" };
            focusKey = "feedback";
            render();
          },
        ),
      ),
    ];
  }

  function rejectStep(info: MergeInfo): Child[] {
    const box = h("textarea", { class: "field-input", "data-key": "feedback", "aria-label": "What needs to change" });
    box.rows = 7;
    box.value = feedback;
    box.placeholder = "What needs to change?";
    const submit = h(
      "button",
      { class: "danger", type: "button", disabled: busy || !feedback.trim(), onclick: () => void requestChanges() },
      info.canReview ? "Request changes" : "Post comment",
    );
    box.addEventListener("input", () => {
      feedback = box.value;
      submit.disabled = busy || !feedback.trim();
    });
    box.addEventListener("keydown", (e) => onCommandEnter(e, () => void requestChanges()));
    return [
      box,
      h(
        "div",
        { class: "finish-actions" },
        h("span", { class: "dim" }, "⌘↩ to submit"),
        h(
          "button",
          {
            class: "toggle",
            type: "button",
            disabled: busy,
            onclick: () => {
              step = { kind: "choose" };
              render();
            },
          },
          "Back",
        ),
        submit,
      ),
    ];
  }

  function methodMenu(info: MergeInfo): HTMLElement {
    const commits = plural(info.commitCount, "commit");
    return h(
      "div",
      { class: "methods", role: "menu", "aria-label": "Merge method" },
      ...(["MERGE", "SQUASH", "REBASE"] as const).map((m) =>
        h(
          "button",
          {
            class: "method",
            type: "button",
            role: "menuitemradio",
            "aria-checked": String(m === method),
            disabled: !info.allowed[m],
            "data-key": `method-${m}`,
            onclick: () => {
              method = m;
              showMethods = false;
              focusKey = "merge";
              render();
            },
          },
          svg("0 0 16 16", CHECK, "icon"),
          h(
            "span",
            { class: "method-text" },
            h("strong", {}, METHODS[m].label),
            h("span", { class: "dim" }, info.allowed[m] ? METHODS[m].describe(commits) : "Not enabled for this repository"),
          ),
        ),
      ),
    );
  }

  function confirmForm(info: MergeInfo): Child[] {
    const queued = info.usesMergeQueue;
    const writesMessage = !queued && method !== "REBASE";
    const confirm = h(
      "button",
      {
        class: "merge-button",
        type: "button",
        "data-key": "confirm",
        disabled: busy || (writesMessage && !headline.trim()),
        onclick: () => void merge(),
      },
      queued ? "Confirm merge when ready" : METHODS[method!].confirm,
    );
    const fields: Child[] = [];
    if (writesMessage) {
      const title = h("input", { class: "field-input", type: "text", "data-key": "headline", "aria-label": "Commit message" });
      title.value = headline;
      title.addEventListener("input", () => {
        headline = title.value;
        confirm.disabled = busy || !headline.trim();
      });
      const description = h("textarea", { class: "field-input", "data-key": "body", "aria-label": "Extended description" });
      description.rows = 6;
      description.value = body;
      description.addEventListener("input", () => (body = description.value));
      const submitOnCommandEnter = (e: KeyboardEvent) => onCommandEnter(e, () => headline.trim() && void merge());
      title.addEventListener("keydown", submitOnCommandEnter);
      description.addEventListener("keydown", submitOnCommandEnter);
      fields.push(
        h("label", { class: "field" }, h("span", {}, "Commit message"), title),
        h("label", { class: "field" }, h("span", {}, "Extended description"), description),
      );
    }
    return [
      ...fields,
      h(
        "div",
        { class: "finish-actions" },
        confirm,
        h(
          "button",
          {
            class: "toggle",
            type: "button",
            disabled: busy,
            onclick: () => {
              confirming = false;
              focusKey = "merge";
              render();
            },
          },
          "Cancel",
        ),
      ),
    ];
  }

  function mergeStep(info: MergeInfo, approval: PostedApproval): Child[] {
    const status = mergeStatus(info, pr.repo);
    const controls: Child[] = [];
    if (status.mergeable && confirming) {
      controls.push(...confirmForm(info));
    } else if (status.mergeable) {
      const queued = info.usesMergeQueue;
      controls.push(
        h(
          "div",
          { class: "split" },
          h(
            "button",
            { class: "merge-button", type: "button", "data-key": "merge", disabled: busy, onclick: startConfirm },
            queued ? "Merge when ready" : METHODS[method!].action,
          ),
          !queued &&
            h(
              "button",
              {
                class: "merge-button caret",
                type: "button",
                title: "Choose how to merge",
                "aria-label": "Choose how to merge",
                "aria-expanded": String(showMethods),
                "data-key": "methods",
                disabled: busy,
                onclick: () => {
                  showMethods = !showMethods;
                  render();
                },
              },
              svg("0 0 16 16", CARET, "icon"),
            ),
        ),
        showMethods && methodMenu(info),
      );
    }
    return [
      approvalNote(approval, true),
      h(
        "div",
        { class: "merge-box" },
        h(
          "div",
          { class: "status" },
          icon(status.tone),
          h("div", {}, h("strong", {}, status.title), status.detail && h("p", { class: "dim" }, status.detail)),
        ),
        ...controls,
      ),
      !confirming &&
        h(
          "div",
          { class: "finish-actions" },
          h("button", { class: "toggle", type: "button", disabled: busy, onclick: () => dialog.close() }, "Not now"),
        ),
    ];
  }

  function doneStep(done: Extract<Step, { kind: "done" }>, info: MergeInfo): Child[] {
    const branch = info.headRefName;
    let branchNote: Child = false;
    if (done.merged && branchDeleted) {
      branchNote = h("p", { class: "dim" }, `Deleted the ${branch} branch.`);
    } else if (done.merged && branchRef) {
      branchNote = h(
        "div",
        { class: "branch" },
        h("p", { class: "dim" }, `You're all set — the ${branch} branch can be safely deleted.`),
        h("button", { class: "toggle", type: "button", disabled: busy, onclick: () => void deleteBranch() }, "Delete branch"),
      );
    } else if (done.merged && info.deletesBranchOnMerge) {
      branchNote = h("p", { class: "dim" }, `GitHub deletes the ${branch} branch once it is merged.`);
    }
    return [
      h("div", { class: "status" }, icon(done.tone), h("div", {}, h("strong", {}, done.title), branchNote)),
      h(
        "div",
        { class: "finish-actions" },
        done.url && h("button", { class: "toggle", type: "button", onclick: () => void openOnGitHub(done.url!) }, "Open in GitHub"),
        h(
          "button",
          {
            class: "primary",
            type: "button",
            "data-key": "leave",
            disabled: busy,
            onclick: () => {
              dialog.close();
              leave();
            },
          },
          "Back to pull requests",
        ),
      ),
    ];
  }

  function content(): Child[] {
    if (!info) {
      return loadError
        ? [
            h("p", { class: "finish-error", role: "alert" }, loadError),
            h("div", { class: "finish-actions" }, h("button", { class: "toggle", type: "button", onclick: () => void load() }, "Try again")),
          ]
        : [h("p", { class: "dim" }, "Loading…")];
    }
    if (step.kind === "done") return doneStep(step, info);
    if (info.state !== "OPEN") {
      return [h("p", { class: "dim" }, `This pull request is ${info.state === "MERGED" ? "already merged" : "closed"}.`)];
    }
    if (step.kind === "merge") return mergeStep(info, step.approval);
    if (step.kind === "reject") return rejectStep(info);
    return chooseStep(info);
  }

  /** Redraws, keeping focus and selection on the control that had them. */
  function render() {
    const active = document.activeElement;
    const typing = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
    const key = focusKey ?? (active instanceof HTMLElement && dialog.contains(active) ? active.dataset.key : undefined);
    const range = !focusKey && typing ? ([active.selectionStart, active.selectionEnd] as const) : undefined;
    focusKey = undefined;
    dialog.replaceChildren(
      header(),
      h("div", { class: "finish-body" }, ...content(), error && h("p", { class: "finish-error", role: "alert" }, error)),
    );
    const target = key ? dialog.querySelector<HTMLElement>(`[data-key="${key}"]`) : null;
    if (target && !(target instanceof HTMLButtonElement && target.disabled)) {
      target.focus();
      if (range && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
        target.setSelectionRange(range[0], range[1]);
      }
    } else if (dialog.open && !dialog.contains(document.activeElement)) {
      dialog.focus();
    }
  }

  return {
    element: dialog,
    open(unviewedFiles: number) {
      unviewed = unviewedFiles;
      error = "";
      checks = 0;
      if (!dialog.open) dialog.showModal();
      render();
      if (step.kind !== "done" && !busy) void load();
    },
    close() {
      if (dialog.open) dialog.close();
    },
  };
}
