import { statSync, unwatchFile, watch, watchFile, type FSWatcher, type Stats } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, join } from "node:path";
import type { RunnerAgentInstructionsReport } from "@opensteer/protocol";
import {
  agentInstructionsErrorMessage,
  isOnThisComputer,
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

  const syncSymlinkPoll = (isSymlink: boolean, isPresent: boolean) => {
    if (signal.aborted) return;
    if (!isSymlink) {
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
      // The poll compares with its own first look, taken a moment after the read above. What
      // changed in between is no change to it, so read once more now that it has begun.
      schedule();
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
          if (name === null || name === "AGENTS.md") {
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
      if (signal.aborted) return;
      const result = await readAgentHomeInstructions(agentHomePath).then(
        (read): Result => (read ? { status: "present", text: read.text } : { status: "missing" }),
        (error: unknown): Result => ({
          status: "unusable",
          message: agentInstructionsErrorMessage(error),
        }),
      );
      const followed =
        entry?.isSymbolicLink() === true &&
        (await isOnThisComputer(path, agentHomePath).catch(() => false));
      if (signal.aborted) return;
      syncSymlinkPoll(followed, result.status === "present");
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
