export type Child = Node | string | null | undefined | false;

interface Props {
  class?: string;
  title?: string;
  type?: string;
  disabled?: boolean;
  hidden?: boolean;
  role?: string;
  popover?: "auto";
  onclick?: (e: MouseEvent) => void;
  [attribute: `aria-${string}` | `data-${string}`]: string | undefined;
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === false) continue;
    if (typeof value === "function") el.addEventListener("click", value as EventListener);
    else el.setAttribute(name, value === true ? "" : String(value));
  }
  el.append(...children.filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

export function svg(viewBox: string, markup: string, className: string): SVGSVGElement {
  const el = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  el.setAttribute("viewBox", viewBox);
  el.setAttribute("class", className);
  el.setAttribute("aria-hidden", "true");
  el.innerHTML = markup;
  return el;
}
