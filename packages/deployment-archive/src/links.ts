import { lstat, symlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * Makes the link `target` at `path`, which is `place` in the tree `root` once it is where it
 * belongs. Windows wants to know whether it leads to a folder; the tree itself says so.
 */
export async function makeLink(
  target: string,
  path: string,
  root: string,
  place = path,
): Promise<void> {
  if (process.platform !== "win32") return symlink(target, path);
  await symlink(target, path, (await leadsToFolder(target, place, root)) ? "dir" : "file");
}

/**
 * Whether the link `target` at `place` leads to a folder of its own tree, by the tree alone: where
 * a link points is kept and never followed.
 */
export async function leadsToFolder(target: string, place: string, root: string): Promise<boolean> {
  if (/^(?:[/\\]|[A-Za-z]:)/u.test(target)) return false;
  const inside = relative(root, resolve(dirname(place), target));
  if (isAbsolute(inside)) return false;
  let at = root;
  for (const name of inside.split(sep)) {
    if (name === "..") return false;
    at = join(at, name);
    if (!(await lstat(at).catch(() => null))?.isDirectory()) return false;
  }
  return true;
}
