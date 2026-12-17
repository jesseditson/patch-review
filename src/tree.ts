export interface TreeDir<T> {
  /** One or more path segments: directories with a single child directory are joined. */
  name: string;
  path: string;
  dirs: TreeDir<T>[];
  files: { name: string; file: T }[];
}

const byName = (a: { name: string }, b: { name: string }) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

export function buildTree<T extends { path: string }>(files: T[]): TreeDir<T> {
  const root: TreeDir<T> = { name: "", path: "", dirs: [], files: [] };
  for (const file of files) {
    const segments = file.path.split("/");
    const name = segments.pop()!;
    let dir = root;
    for (const segment of segments) {
      let next = dir.dirs.find((d) => d.name === segment);
      if (!next) {
        next = { name: segment, path: `${dir.path}${segment}/`, dirs: [], files: [] };
        dir.dirs.push(next);
      }
      dir = next;
    }
    dir.files.push({ name, file });
  }
  const finish = (dir: TreeDir<T>): TreeDir<T> => {
    let { name, path, dirs, files } = dir;
    while (name && dirs.length === 1 && !files.length) {
      const only = dirs[0]!;
      name = `${name}/${only.name}`;
      ({ path, dirs, files } = only);
    }
    return { name, path, dirs: dirs.map(finish).sort(byName), files: files.sort(byName) };
  };
  return finish(root);
}

export function treeOrder<T>(dir: TreeDir<T>): T[] {
  return [...dir.dirs.flatMap(treeOrder), ...dir.files.map((f) => f.file)];
}
