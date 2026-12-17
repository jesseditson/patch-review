import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { h } from "./dom.ts";
import { viewedWrites } from "./github.ts";
import { stateWrites } from "./store.ts";

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

const notice = h("div", { class: "update", role: "status", hidden: true });
// Keeps the keyboard focus where the reader is typing.
notice.addEventListener("mousedown", (e) => e.preventDefault());

let installing = false;
let postponed = "";

function show(message: string, ...buttons: HTMLElement[]) {
  notice.replaceChildren(h("p", {}, message), ...buttons);
  notice.hidden = false;
}

const button = (label: string, onclick: () => void, className = "toggle") =>
  h("button", { class: className, type: "button", onclick }, label);

const close = () => button("Close", () => (notice.hidden = true));

async function install(version: string) {
  installing = true;
  show(`Updating to ${version}…`);
  try {
    await invoke("install_update");
    await Promise.allSettled([viewedWrites(), stateWrites()]);
    await invoke("restart");
  } catch (e) {
    installing = false;
    show(`Could not update: ${e}`, close());
  }
}

async function check({ asked }: { asked: boolean }) {
  if (installing) return;
  if (asked) show("Checking for updates…");
  try {
    const version = await invoke<string | null>("check_for_update");
    if (version && (asked || version !== postponed)) {
      const later = () => {
        postponed = version;
        notice.hidden = true;
      };
      show(
        `Patch Review ${version} is available.`,
        button("Later", later),
        button("Update and restart", () => void install(version), "primary"),
      );
    } else if (asked) {
      show("Patch Review is up to date.", close());
    }
  } catch (e) {
    if (asked) show(`Could not check for updates: ${e}`, close());
    else console.error("Could not check for updates", e);
  }
}

export function watchForUpdates(): void {
  document.body.append(notice);
  void listen("check-for-updates", () => check({ asked: true }));
  if (import.meta.env.DEV) return;
  void check({ asked: false });
  setInterval(() => void check({ asked: false }), CHECK_EVERY_MS);
}
