/** Prism grammars, and the extensions of the files they read. */
const EXTENSIONS = {
  bash: "sh bash zsh",
  c: "c",
  cpp: "h cc cpp cxx hh hpp hxx ino metal",
  csharp: "cs csx",
  css: "css",
  dart: "dart",
  docker: "dockerfile",
  elixir: "ex exs",
  go: "go",
  graphql: "graphql gql",
  hcl: "tf tfvars hcl",
  ini: "ini cfg conf properties",
  java: "java",
  json: "json jsonc json5 webmanifest",
  jsx: "js jsx mjs cjs",
  kotlin: "kt kts",
  less: "less",
  lua: "lua",
  makefile: "mk",
  markdown: "md mdx markdown",
  markup: "html htm xhtml xml svg vue svelte astro liquid hbs erb ejs plist xib storyboard entitlements csproj",
  objectivec: "m mm",
  php: "php",
  protobuf: "proto",
  python: "py pyi pyw",
  ruby: "rb rake gemspec ru",
  rust: "rs",
  scala: "scala sbt",
  scss: "scss",
  sql: "sql",
  swift: "swift",
  toml: "toml",
  tsx: "tsx",
  typescript: "ts mts cts",
  yaml: "yml yaml",
  zig: "zig zon",
};

/** Prism grammars, and the files they read whatever the extension, in lower case. */
const FILE_NAMES = {
  bash: ".bashrc .bash_profile .zshrc .zprofile .profile .envrc",
  docker: "dockerfile containerfile",
  ini: ".editorconfig .gitconfig .npmrc",
  json: ".babelrc .eslintrc .prettierrc .swcrc",
  makefile: "makefile gnumakefile",
  ruby: "gemfile rakefile podfile fastfile brewfile",
  toml: "cargo.lock poetry.lock uv.lock",
};

const byName = (grammars: Record<string, string>) =>
  new Map(Object.entries(grammars).flatMap(([grammar, names]) => names.split(" ").map((name) => [name, grammar])));

const byExtension = byName(EXTENSIONS);
const byFileName = byName(FILE_NAMES);

/** The Prism grammar for a file, or undefined for one to show as plain text. */
export function languageOf(path: string): string | undefined {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (/^(dockerfile|containerfile)\./.test(name)) return "docker";
  const dot = name.lastIndexOf(".");
  return byFileName.get(name) ?? (dot > 0 ? byExtension.get(name.slice(dot + 1)) : undefined);
}
