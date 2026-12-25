import { homedir, tmpdir } from "node:os";

/** How a whole path begins that says so: a file URL, and Windows' longest way of writing one. */
const start = String.raw`(?:file:\/\/\/?|\\\\\?\\)?`;
const between = String.raw`[\\/]+`;
const folders = `(?:[^\\s"'\`:;,()\\\\/]+${between})`;
const anyPath = new RegExp(`(?<![\\w.:/\\\\])${start}(?:[A-Za-z]:)?${between}${folders}+`, "gu");

/** This folder and what follows it, with either kind of slash, as in a URL, and in any case. */
const pathIn = (root: string) => {
  const names = root
    .split(/[\\/]+/u)
    .map((name) => `${name}|${encodeURI(name)}`.replace(/[$()*+.?[\]^{}]/gu, "\\$&"));
  return new RegExp(`${start}(?:${names.join(`)${between}(?:`)})(?:${between}${folders}*)?`, "giu");
};

/** A message that leaves this computer: no path in it says whose it is, or where things are. */
export function withoutPaths(message: string, own = [homedir(), tmpdir()]): string {
  return own
    .filter((root) => root.length > 1)
    .reduce((text, root) => text.replace(pathIn(root), ""), message)
    .replace(anyPath, "")
    .trim()
    .slice(0, 500);
}
