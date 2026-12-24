import { statSync, unwatchFile, watch, watchFile, type FSWatcher, type Stats } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import { basename, isAbsolute, join, relative } from "node:path";
import type { RunnerAgentInstructionsReport } from "@opensteer/protocol";
import {
  agentInstructionsErrorMessage,
  isOutsideRoot,
  readAgentHomeInstructions,
} from "./agent-home.js";

type Result = RunnerAgentInstructionsReport["result"];

const recoveryPollIntervalMs = 2_000;

function dirIdentity(dirPath: string): string | null {
  try {
    const stat = statSync(dirPath, { bigint: true });
    return stat.isDirectory() ? `${stat.dev}/${stat.ino}` : null;
  } catch {
    return null;
  }
}

/** The same entry of a folder, however its name is written. */
const nameKey = (name: string) => name.normalize("NFC").toLowerCase();

const maxLinks = 40;

/**
 * Every folder a linked AGENTS.md is looked up in, missing ones included, with the names looked up
 * there: no other change can lead the link elsewhere. Null once it leaves Agent home, whose parents
 * can be as large as the disk to watch.
 */
async function linkedNames(home: string): Promise<ReadonlyMap<string, Set<string>> | null> {
  const names = new Map<string, Set<string>>();
  let folder = home;
  let rest = ["AGENTS.md"];
  for (let links = 0; rest.length > 0;) {
    const name = rest.shift()!;
    const path = join(folder, name);
    if (isOutsideRoot(relative(home, path))) return null;
    if (name === "" || name === "." || name === "..") {
      folder = path;
      continue;
    }
    names.set(folder, (names.get(folder) ?? new Set()).add(nameKey(name)));
    const target = await readlink(path).catch(() => null);
    if (target === null) {
      folder = path;
      continue;
    }
    if ((links += 1) > maxLinks) return null;
    if (isAbsolute(target)) folder = home;
    const from = isAbsolute(target) ? relative(home, target) : target;
    rest = [...from.split(process.platform === "win32" ? /[\\/]/u : "/"), ...rest];
  }
  return names;
}

/** Reports the initial read and watches Agent home until the Host connection ends. */
export function watchAgentHomeInstructions(
  agentHomePath: string,
  signal: AbortSignal,
  report: (result: Result) => Promise<void>,
): Promise<void> {
  signal.throwIfAborted();
  let timer: NodeJS.Timeout | undefined;
  let recoveryTimer: NodeJS.Timeout | undefined;
  let homeWatcher: FSWatcher | undefined;
  let watchedHomeKey: string | undefined;
  let pollingSymlink = false;
  let polledPresent: boolean | undefined;
  let linkNames: ReadonlyMap<string, ReadonlySet<string>> = new Map();
  const linkWatchers = new Map<
    string,
    { readonly identity: string; readonly watcher: FSWatcher }
  >();
  let reports = Promise.resolve();

  const path = join(agentHomePath, "AGENTS.md");
  const homeBase = basename(agentHomePath);

  const onSymlinkStat = (curr: Stats, prev: Stats) => {
    if (
      curr.ino === prev.ino &&
      curr.size === prev.size &&
      curr.mtimeMs === prev.mtimeMs &&
      curr.ctimeMs === prev.ctimeMs
    ) {
      return;
    }
    schedule();
  };

  /** Watches the folders a link leads through. False when one of them cannot be watched. */
  const watchLink = (names: ReadonlyMap<string, ReadonlySet<string>>): boolean => {
    linkNames = names;
    for (const [folder, { identity, watcher }] of linkWatchers) {
      if (names.has(folder) && dirIdentity(folder) === identity) continue;
      watcher.close();
      linkWatchers.delete(folder);
    }
    for (const folder of names.keys()) {
      // Agent home has its own watch, and a missing folder is seen to appear in the one before it.
      if (folder === agentHomePath || linkWatchers.has(folder)) continue;
      const identity = dirIdentity(folder);
      if (identity === null) continue;
      try {
        const watcher = watch(folder, { persistent: false }, (_event, name) => {
          if (name === null || linkNames.get(folder)?.has(nameKey(name))) schedule();
        });
        watcher.on("error", () => {
          watcher.close();
          if (linkWatchers.get(folder)?.watcher === watcher) linkWatchers.delete(folder);
          schedule();
        });
        linkWatchers.set(folder, { identity, watcher });
        // Reads once more what may have changed before the watch took hold.
        schedule();
      } catch {
        return false;
      }
    }
    return true;
  };

  const syncSymlinkPoll = (needed: boolean, isPresent: boolean) => {
    if (signal.aborted) return;
    if (!needed) {
      if (!pollingSymlink) return;
      pollingSymlink = false;
      polledPresent = undefined;
      unwatchFile(path, onSymlinkStat);
      return;
    }
    // Re-arm when presence flips so watchFile's baseline stat stays in sync if
    // the directory watch triggered a read before the next 500 ms poll tick.
    if (!pollingSymlink || polledPresent !== isPresent) {
      if (pollingSymlink) unwatchFile(path, onSymlinkStat);
      pollingSymlink = true;
      polledPresent = isPresent;
      watchFile(path, { persistent: false, interval: 500 }, onSymlinkStat);
    }
  };

  const syncRecoveryTimer = () => {
    if (signal.aborted) return;
    if (!homeWatcher) {
      if (!recoveryTimer) {
        recoveryTimer = setInterval(() => {
          if (signal.aborted) return;
          void readAndReport();
        }, recoveryPollIntervalMs);
        recoveryTimer.unref();
      }
    } else if (recoveryTimer) {
      clearInterval(recoveryTimer);
      recoveryTimer = undefined;
    }
  };

  const dropHomeWatcherIfReplaced = (): boolean => {
    if (!homeWatcher || dirIdentity(agentHomePath) === watchedHomeKey) return false;
    homeWatcher.close();
    homeWatcher = undefined;
    watchedHomeKey = undefined;
    syncRecoveryTimer();
    return true;
  };

  const attachHomeWatcher = () => {
    if (signal.aborted || homeWatcher) return;
    // The directory watch sees editors replace the entry, including replacements of a symlink.
    const identity = dirIdentity(agentHomePath);
    if (identity !== null) {
      try {
        const watcher = watch(agentHomePath, { persistent: false }, (event, name) => {
          if (
            name === null ||
            name === "AGENTS.md" ||
            linkNames.get(agentHomePath)?.has(nameKey(name))
          ) {
            dropHomeWatcherIfReplaced();
            schedule();
            return;
          }
          if ((event === "rename" || name === homeBase) && dropHomeWatcherIfReplaced()) {
            schedule();
          }
        });
        if (dirIdentity(agentHomePath) !== identity) {
          watcher.close();
        } else {
          watcher.on("error", () => {
            watcher.close();
            if (homeWatcher === watcher) {
              homeWatcher = undefined;
              watchedHomeKey = undefined;
              syncRecoveryTimer();
            }
          });
          homeWatcher = watcher;
          watchedHomeKey = identity;
        }
      } catch {
        // A missing directory is covered by recovery polling until it returns.
      }
    }
    syncRecoveryTimer();
  };

  const readAndReport = () => {
    reports = reports.then(async () => {
      if (signal.aborted) return;
      if (dropHomeWatcherIfReplaced() || !homeWatcher) attachHomeWatcher();
      const entry = await lstat(path).catch(() => null);
      const isSymlink = entry?.isSymbolicLink() === true;
      const names = isSymlink ? await linkedNames(agentHomePath) : null;
      if (signal.aborted) return;
      const watched = watchLink(names ?? new Map()) && names !== null;
      const result = await readAgentHomeInstructions(agentHomePath).then(
        (read): Result => (read ? { status: "present", text: read.text } : { status: "missing" }),
        (error: unknown): Result => ({
          status: "unusable",
          message: agentInstructionsErrorMessage(error),
        }),
      );
      if (signal.aborted) return;
      syncSymlinkPoll(isSymlink && !watched, result.status === "present");
      await report(result).catch(() => undefined);
    });
    return reports;
  };
  const schedule = () => {
    if (signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(() => void readAndReport(), 200);
  };

  attachHomeWatcher();
  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
      if (recoveryTimer) clearInterval(recoveryTimer);
      homeWatcher?.close();
      homeWatcher = undefined;
      watchedHomeKey = undefined;
      for (const { watcher } of linkWatchers.values()) watcher.close();
      linkWatchers.clear();
      if (pollingSymlink) {
        pollingSymlink = false;
        polledPresent = undefined;
        unwatchFile(path, onSymlinkStat);
      }
    },
    { once: true },
  );
  return readAndReport();
}
