# Patch Review

Review GitHub pull requests the way `git add -p` stages changes: one hunk at a time, with the same
keys. A file is marked viewed on GitHub once every hunk is accepted with `y` or commented on with
`n`. Going back to a file asks about the hunks that are left.

`n` comments on lines you drag over or number (`12`, `12-18`, `-12` for a deleted line). Return
posts the comment, shift-return adds a line and escape cancels.

`u` takes back your last decision and returns to its hunk, in an earlier file if need be; press it
again to step further back. It undoes everything an `a` or `d` decided at once. Comments and
suggestions you posted stay on GitHub.

Needs the GitHub CLI, signed in (`gh auth login`).

The half-filled circle at the top of either screen picks a theme. System follows macOS.

```sh
npm install
npm run dev     # run with hot reload
npm run build   # src-tauri/target/release/bundle/macos/Patch Review.app
npm test        # includes a fuzz of the prompt against the real git add -p (SEEDS=250 for more)
```

## Releases

```sh
npm version minor          # or patch, major: bumps the version, commits and tags it
git push --follow-tags     # builds, signs, notarizes and publishes the tag as a release
```

Installed copies look for a newer release at launch and every six hours, and from Check for
Updates… in the app menu.
