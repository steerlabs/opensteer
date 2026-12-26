import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { cp, lstat, mkdir, readdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

/** Publish a stopped Home or Runner only once every file is in place. The caller owns staging. */
export async function copyStoppedDirectory(
  source: string,
  destination: string,
  staging: string,
  omit: ReadonlySet<string>,
): Promise<void> {
  await rm(staging, { force: true, recursive: true });
  await mkdir(staging, { mode: 0o700, recursive: true });
  // A copy process left behind by a quit must never write into the next attempt.
  const copying = path.join(staging, randomUUID());
  let clone = process.platform === "darwin";
  try {
    await cp(source, copying, {
      recursive: true,
      verbatimSymlinks: true,
      preserveTimestamps: true,
      mode: constants.COPYFILE_FICLONE,
      filter: async (file, target) => {
        if (omit.has(file)) return false;
        const entry = await lstat(file);
        if (entry.isSocket() || entry.isFIFO()) return false;
        if (!clone || !entry.isDirectory()) return true;
        // Descend normally where a file must stay behind. Clone whole eligible subtrees,
        // including the Runner's private agent state. Node's copy flag doesn't clone on APFS.
        for (const excluded of omit) if (excluded.startsWith(file + path.sep)) return true;
        const entries = await readdir(file, { recursive: true, withFileTypes: true });
        if (entries.some((child) => child.isSocket() || child.isFIFO())) return true;
        try {
          await run("/bin/cp", ["-cRPp", file, target]);
          return false;
        } catch {
          // Only this attempt could have created target. Retry with an ordinary copy.
          clone = false;
          await rm(target, { force: true, recursive: true });
          return true;
        }
      },
    });
    await rename(copying, destination);
  } finally {
    await rm(staging, { force: true, recursive: true });
  }
}
