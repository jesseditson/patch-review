# Archival Review

Review GitHub pull requests the way `git add -p` stages changes: one hunk at a time, with the same
keys. Files you accept every hunk of are marked viewed on GitHub.

Needs the GitHub CLI, signed in (`gh auth login`).

```sh
npm install
npm run dev     # run with hot reload
npm run build   # src-tauri/target/release/bundle/macos/Archival Review.app
npm test        # includes a fuzz of the prompt against the real git add -p (SEEDS=250 for more)
```
