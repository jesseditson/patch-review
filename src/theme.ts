import { h, svg } from "./dom.ts";
import { saveState, state } from "./store.ts";

/** Each but the first has its colors in themes.css. */
export const THEMES = [
  { id: "system", label: "System" },
  { id: "light", label: "Light" },
  { id: "dark", label: "Dark" },
  { id: "gruvbox-light", label: "Gruvbox Light" },
  { id: "gruvbox-dark", label: "Gruvbox Dark" },
  { id: "dracula", label: "Dracula" },
];

const currentTheme = () => THEMES.find(({ id }) => id === state.theme) ?? THEMES[0]!;

export function applyTheme(): void {
  document.documentElement.dataset.theme = currentTheme().id;
}

/** A button that opens a menu of themes, each applied as it is picked. */
export function createThemePicker(onClose?: () => void): HTMLElement {
  const menu = h("div", { class: "menu themes", popover: "auto", role: "radiogroup", "aria-label": "Theme" });
  const button = h(
    "button",
    { class: "icon-button", type: "button", title: "Theme", "aria-label": "Theme" },
    svg(
      "0 0 16 16",
      `<circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 2.5a5.5 5.5 0 0 1 0 11z" fill="currentColor"/>`,
      "icon",
    ),
  );
  button.popoverTargetElement = menu;

  const options = THEMES.map(({ id, label }) => {
    const input = h("input", { type: "radio" });
    input.name = "theme";
    input.addEventListener("change", () => {
      state.theme = id;
      saveState();
      applyTheme();
    });
    const swatch = h("span", { class: "swatch", "data-theme": id, "aria-hidden": "true" }, h("i"), h("i"), h("i"));
    menu.append(h("label", { class: "menu-row" }, input, h("span", { class: "menu-name" }, label), swatch));
    return { id, input };
  });

  menu.addEventListener("beforetoggle", (e) => {
    if (e.newState !== "open") return;
    menu.style.right = `${window.innerWidth - button.getBoundingClientRect().right}px`;
    for (const { id, input } of options) input.checked = id === currentTheme().id;
  });
  menu.addEventListener("toggle", (e) => {
    if (e.newState === "open") options.find(({ input }) => input.checked)?.input.focus();
    else onClose?.();
  });
  menu.addEventListener("keydown", (e) => {
    if (e.key === "Enter") menu.hidePopover();
    e.stopPropagation();
  });

  const element = h("div", { class: "theme-picker" }, button, menu);
  // The review takes the keyboard back when the mouse is released outside a control.
  element.addEventListener("mouseup", (e) => e.stopPropagation());
  return element;
}
