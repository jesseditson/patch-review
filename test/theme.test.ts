import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { loadState, state } from "../src/store.ts";
import { THEMES } from "../src/theme.ts";

type Colors = Record<string, string>;

const css = (file: string) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");

const colorsIn = (block: string): Colors =>
  Object.fromEntries([...block.matchAll(/--([\w-]+): ([^;]*#[^;]*);/g)].map((m) => [m[1]!, m[2]!]));

const defaults = colorsIn(css("style.css").split("}")[0]!);

function palettes(id: string): Colors[] {
  const block = new RegExp(`^\\[data-theme="${id}"\\] \\{([^}]*)\\}`, "m").exec(css("themes.css"))?.[1] ?? "";
  const colors = { ...defaults, ...colorsIn(block) };
  const scheme = /color-scheme: (\w+);/.exec(block)?.[1];
  return (scheme ? [scheme] : ["light", "dark"]).map((side) =>
    Object.fromEntries(
      Object.entries(colors).map(([name, value]) => {
        const pair = /^light-dark\((.*), (.*)\)$/.exec(value);
        return [name, pair ? pair[side === "light" ? 1 : 2]! : value];
      }),
    ),
  );
}

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrast(a: string, b: string): number {
  const [dark, light] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (light! + 0.05) / (dark! + 0.05);
}

test("every theme keeps its text readable on every background", () => {
  const syntax = Object.keys(defaults).filter((name) => name.startsWith("syn-"));
  assert.equal(syntax.length, 8);
  const tones = ["dim", "blue", "cyan", "green", "red", "yellow", "purple"];
  const pairs: [name: string, on: string, atLeast: number][] = [
    ...["bg", "add-bg", "del-bg", "here"].flatMap((on) =>
      ["text", ...syntax].map((name): [string, string, number] => [name, on, 4.5]),
    ),
    ...["bg", "side", "term"].flatMap((on) => tones.map((name): [string, string, number] => [name, on, 4])),
    ["dim", "add-bg", 4],
    ["dim", "del-bg", 4],
    ["green", "add-bg", 4],
    ["red", "del-bg", 4],
  ];
  const poor = THEMES.flatMap(({ id }) =>
    palettes(id).flatMap((colors) =>
      pairs
        .map(([name, on, atLeast]) => ({ name, on, atLeast, ratio: contrast(colors[name]!, colors[on]!) }))
        .filter(({ ratio, atLeast }) => ratio < atLeast)
        .map(({ name, on, ratio }) => `${id}: ${name} on ${on} is ${ratio.toFixed(2)}`),
    ),
  );
  assert.deepEqual(poor, []);
});

test("every theme but the default ones sets every color", () => {
  for (const { id } of THEMES.slice(3)) {
    const block = new RegExp(`^\\[data-theme="${id}"\\] \\{([^}]*)\\}`, "m").exec(css("themes.css"))![1]!;
    assert.deepEqual(Object.keys(colorsIn(block)).sort(), Object.keys(defaults).sort(), id);
  }
});

test("loads state saved before there were themes", async () => {
  const saved = { hideDrafts: true, showDone: false, repos: ["a/b"], hunks: {} };
  Object.assign(globalThis, {
    window: { __TAURI_INTERNALS__: { invoke: async () => JSON.stringify(saved) } },
  });
  await loadState();
  assert.deepEqual(state, { ...saved, theme: "system" });
});
