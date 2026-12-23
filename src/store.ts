import { invoke } from "@tauri-apps/api/core";

interface State {
  hideDrafts: boolean;
  showDone: boolean;
  /** The repositories to list, or none for all of them. */
  repos: string[];
  /** The id of a theme in theme.ts. */
  theme: string;
  /** Pull request id, then file path, to the keys of the hunks marked viewed. */
  hunks: Record<string, Record<string, string[]>>;
}

export const state: State = { hideDrafts: false, showDone: false, repos: [], theme: "system", hunks: {} };

export async function loadState(): Promise<void> {
  const json = await invoke<string | null>("read_state");
  if (json) Object.assign(state, JSON.parse(json));
}

let writing: Promise<void> = Promise.resolve();

export const stateWrites = () => writing;

export function saveState(): void {
  const json = JSON.stringify(state);
  writing = writing
    .then(() => invoke<void>("write_state", { json }))
    .catch((e) => console.error("Could not save review progress", e));
}

export const savedHunks = (prId: string, path: string) => state.hunks[prId]?.[path] ?? [];

export function saveHunks(prId: string, path: string, keys: string[]): void {
  const files = (state.hunks[prId] ??= {});
  if (keys.length) files[path] = keys;
  else delete files[path];
  if (!Object.keys(files).length) delete state.hunks[prId];
  saveState();
}

export function forgetPullRequests(ids: string[]): void {
  const known = ids.filter((id) => state.hunks[id]);
  for (const id of known) delete state.hunks[id];
  if (known.length) saveState();
}
