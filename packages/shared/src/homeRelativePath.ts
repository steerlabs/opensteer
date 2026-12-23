import path from "node:path";
import { isNetworkPath } from "./fileHref.js";

/**
 * A full path as one inside `home`, with forward slashes, "" for `home` itself; null when it lies
 * anywhere else. By the rules of `home`'s own system, which need not be this computer's.
 */
export function homeRelativePath(home: string, file: string): string | null {
  const paths = home.startsWith("/") ? path.posix : path.win32;
  if (
    !paths.isAbsolute(file) ||
    file.startsWith("/") !== home.startsWith("/") ||
    isNetworkPath(file) ||
    file.split(/[/\\]/u).includes("..")
  )
    return null;
  const rel = paths.relative(home, file);
  if (rel === ".." || rel.startsWith(".." + paths.sep) || paths.isAbsolute(rel)) return null;
  return rel.split(paths.sep).join("/");
}
