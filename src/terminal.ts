import { h } from "./dom.ts";

export type Tone = "plain" | "header" | "range" | "error" | "note";

interface Handlers {
  onLine(text: string): void;
  onChange(text: string): void;
  onEscape(): void;
  /** Offered each key pressed while the input is empty; returns whether it was used. */
  onScrollKey(e: KeyboardEvent): boolean;
}

/** A scrollback with an input at its end. */
export function createTerminal({ onLine, onChange, onEscape, onScrollKey }: Handlers) {
  const log = h("div", { class: "term-log", role: "log" });
  const promptText = h("span", { class: "term-prompt" });
  const input = h("textarea", { class: "term-input", "aria-label": "Command" });
  input.rows = 1;
  input.autocapitalize = "off";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("autocorrect", "off");
  const entry = h("div", { class: "term-entry", hidden: true }, promptText, input);
  const element = h("section", { class: "terminal", "aria-label": "Terminal" }, log, entry);

  let multiline = false;

  const toEnd = () => (element.scrollTop = element.scrollHeight);

  function setValue(text: string) {
    input.value = text;
    changed();
  }

  function changed() {
    input.style.height = "auto";
    input.style.height = `${input.scrollHeight}px`;
    toEnd();
    onChange(input.value);
  }

  function submit(text: string) {
    setValue("");
    log.append(h("div", {}, h("span", { class: "term-prompt" }, promptText.textContent), text));
    entry.hidden = true;
    onLine(text);
  }

  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (e.key === "Enter" && !(e.shiftKey && multiline)) {
      e.preventDefault();
      submit(input.value);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onEscape();
    } else if (e.ctrlKey && e.key === "u") {
      setValue("");
      e.preventDefault();
    } else if (!input.value && onScrollKey(e)) {
      e.preventDefault();
    }
  });

  input.addEventListener("input", changed);

  return {
    element,
    submit,
    fill: setValue,
    print(text: string, tone: Tone = "plain") {
      log.append(h("div", { class: `term-${tone}` }, text));
      toEnd();
    },
    ask(prompt: string, options: { multiline?: boolean } = {}) {
      multiline = options.multiline ?? false;
      promptText.textContent = prompt;
      entry.hidden = false;
      toEnd();
      input.focus({ preventScroll: true });
    },
    /** Drops an unanswered prompt, keeping it in the scrollback as git's would be. */
    interrupt() {
      if (entry.hidden) return;
      log.append(h("div", { class: "term-prompt" }, promptText.textContent));
      setValue("");
      entry.hidden = true;
    },
    focus({ scroll = true } = {}) {
      if (scroll) toEnd();
      input.focus({ preventScroll: true });
    },
  };
}
