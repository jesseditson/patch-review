import { h } from "./dom.ts";

export type Tone = "plain" | "header" | "range" | "error" | "note";

/** A scrollback with one line of input at its end. */
export function createTerminal(onLine: (text: string) => void, onScrollKey: (e: KeyboardEvent) => boolean) {
  const log = h("div", { class: "term-log", role: "log" });
  const promptText = h("span", { class: "term-prompt" });
  const input = h("input", { class: "term-input", type: "text", "aria-label": "Command" });
  input.autocapitalize = "off";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("autocorrect", "off");
  const entry = h("div", { class: "term-entry", hidden: true }, promptText, input);
  const element = h("section", { class: "terminal", "aria-label": "Terminal" }, log, entry);

  const toEnd = () => (element.scrollTop = element.scrollHeight);

  function submit(text: string) {
    input.value = "";
    log.append(h("div", {}, h("span", { class: "term-prompt" }, promptText.textContent), text));
    entry.hidden = true;
    onLine(text);
  }

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      submit(input.value);
    } else if (e.ctrlKey && e.key === "u") {
      input.value = "";
      e.preventDefault();
    } else if (!input.value && onScrollKey(e)) {
      e.preventDefault();
    }
  });

  return {
    element,
    submit,
    print(text: string, tone: Tone = "plain") {
      log.append(h("div", { class: `term-${tone}` }, text));
      toEnd();
    },
    ask(prompt: string) {
      promptText.textContent = prompt;
      entry.hidden = false;
      toEnd();
      input.focus({ preventScroll: true });
    },
    /** Drops an unanswered prompt, keeping it in the scrollback as git's would be. */
    interrupt() {
      if (entry.hidden) return;
      log.append(h("div", { class: "term-prompt" }, promptText.textContent));
      input.value = "";
      entry.hidden = true;
    },
    focus({ scroll = true } = {}) {
      if (scroll) toEnd();
      input.focus({ preventScroll: true });
    },
  };
}
