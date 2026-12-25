import { dirname, join, normalize } from "node:path";
// Static import edges between tracked files, dependency-free so `changes` can run before
// install. Relative specifiers resolve to files; bare ones are kept as package names for
// the caller to match against workspace names.
const code = /\.[cm]?[jt]sx?$/;
const specifier =
  /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|\bvi\.mock\s*\(\s*)["']([^"'\n]+)["']/g;
// A file read from beside the module, `new URL("../x", import.meta.url)`; a template names a folder.
const beside = /\bnew URL\(\s*(["'`])(\.[^"'`$]*)(\$\{)?[^"'`]*\1,\s*import\.meta\.url\s*,?\s*\)/g;
// Vitest configs name setup files, runners and reporters as plain "./" strings.
const configString = /["'](\.\/[^"'\n]+\.[cm]?[jt]sx?)["']/g;
const candidates = (path) => {
  const stem = path.replace(/\.[cm]?jsx?$/, "");
  return [
    path,
    `${stem}.ts`,
    `${stem}.tsx`,
    `${stem}.mts`,
    `${stem}.cts`,
    `${path}.ts`,
    `${path}.tsx`,
    `${path}.js`,
    `${path}.mjs`,
    join(path, "index.ts"),
    join(path, "index.tsx"),
    join(path, "index.js"),
  ];
};
const packageOf = (name) =>
  name
    .split("/")
    .slice(0, name.startsWith("@") ? 2 : 1)
    .join("/");
export function importEdges(files, read) {
  const tracked = new Set(files);
  const edges = { files: new Map(), packages: new Map(), bare: new Map() };
  const within = (path) => {
    const folder = `${path.replace(/\/$/u, "")}/`;
    return folder === "./" || folder.startsWith("../")
      ? []
      : files.filter((file) => file.startsWith(folder));
  };
  for (const file of files) {
    if (!code.test(file)) continue;
    const text = read(file);
    if (text === undefined) continue;
    const targets = new Set();
    const packages = new Set();
    const bare = new Set();
    // A bundler's query (`?url`, `?worker`) says how to import the file, not which.
    const found = [...text.matchAll(specifier)].map((m) => m[1].replace(/\?.*$/u, ""));
    if (/(?:^|\/)vitest[^/]*\.config\.[cm]?[jt]s$/.test(file))
      found.push(...[...text.matchAll(configString)].map((m) => m[1]));
    for (const name of found) {
      if (name.startsWith(".")) {
        const base = normalize(join(dirname(file), name));
        const hit = candidates(base).find((candidate) => tracked.has(candidate));
        if (hit && hit !== file) targets.add(hit);
      } else {
        bare.add(name);
        packages.add(packageOf(name));
      }
    }
    for (const [, , path, template] of text.matchAll(beside)) {
      const base = normalize(join(dirname(file), path));
      const hit = template
        ? undefined
        : candidates(base).find((candidate) => tracked.has(candidate));
      if (hit) targets.add(hit);
      else for (const inside of within(base)) targets.add(inside);
    }
    targets.delete(file);
    edges.files.set(file, [...targets]);
    edges.packages.set(file, [...packages]);
    edges.bare.set(file, [...bare]);
  }
  return edges;
}
/** Every file `roots` reach through relative imports, roots included. */
export function importClosure(roots, files) {
  const seen = new Set();
  const pending = [...roots];
  while (pending.length) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    pending.push(...(files.get(file) ?? []));
  }
  return seen;
}
/** Every file that reaches `file` through relative imports, excluding itself. */
export function importers(file, reverse) {
  const seen = importClosure([file], reverse);
  seen.delete(file);
  return seen;
}
export function reverseEdges(files) {
  const reverse = new Map();
  for (const [from, targets] of files)
    for (const to of targets) {
      const importing = reverse.get(to);
      if (importing) importing.push(from);
      else reverse.set(to, [from]);
    }
  return reverse;
}
/** Every file an `exports` entry names, under any condition. */
const exported = (entry) =>
  typeof entry === "string" ? [entry] : entry ? Object.values(entry).flatMap(exported) : [];
/**
 * `edges.files` with imports across workspaces added: a bare import of a workspace package leads
 * to the source files its manifest's `exports` names. One that names no tracked file (an asset, a
 * built output) stands for its whole package and all that package depends on, listed in `whole`.
 * @param {Set<string>} known every tracked file
 * @param {{ name: string, dir: string }[]} workspaces
 */
export function workspaceEdges(edges, known, workspaces, read) {
  const byName = new Map(
    workspaces.map(({ name, dir }) => {
      const manifest = JSON.parse(read(`${dir}/package.json`) ?? "{}");
      return [name, { dir, exports: manifest.exports ?? { ".": manifest.main ?? "./index.ts" } }];
    }),
  );
  const resolved = new Map();
  const resolveBare = (name) => {
    const owner = packageOf(name);
    const workspace = byName.get(owner);
    if (!workspace) return undefined;
    const subpath = `.${name.slice(owner.length)}`;
    const { exports } = workspace;
    let targets =
      typeof exports === "string"
        ? [exports].filter(() => subpath === ".")
        : exported(exports[subpath]);
    for (const [pattern, entry] of targets.length ? [] : Object.entries(exports)) {
      const [start, end] = pattern.split("*");
      if (end !== undefined && subpath.startsWith(start) && subpath.endsWith(end))
        targets = exported(entry).map((target) =>
          target.replace("*", subpath.slice(start.length, subpath.length - end.length)),
        );
    }
    const files = targets.flatMap(
      (target) =>
        candidates(join(workspace.dir, target)).find((candidate) => known.has(candidate)) ?? [],
    );
    return files.length ? { files } : { whole: owner };
  };
  const files = new Map();
  const whole = new Map();
  for (const [file, targets] of edges.files) {
    const across = [];
    for (const name of edges.bare.get(file)) {
      if (!resolved.has(name)) resolved.set(name, resolveBare(name));
      const found = resolved.get(name);
      if (found?.files) across.push(...found.files);
      else if (found) whole.set(file, [...(whole.get(file) ?? []), found.whole]);
    }
    files.set(file, [...targets, ...across]);
  }
  return { files, whole };
}
