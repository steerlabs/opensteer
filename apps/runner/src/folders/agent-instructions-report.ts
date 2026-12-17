import { unwatchFile, watch, watchFile, type FSWatcher } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { RunnerAgentInstructionsReport } from "@opensteer/protocol";
import { agentInstructionsErrorMessage, readAgentHomeInstructions } from "./agent-home.js";

type Result = RunnerAgentInstructionsReport["result"];

const recoveryPollIntervalMs = 2_000;

function isOutsideRoot(rel: string): boolean {
  return rel === ".." || rel.startsWith(`..${sep}`) || rel.startsWith("../") || isAbsolute(rel);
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
  let targetWatcher: FSWatcher | undefined;
  let watchedTargetDir: string | undefined;
  let watchedTargetBase: string | undefined;
  let pollingTargetFallback = false;
  let targetWatchFailed = false;
  let reports = Promise.resolve();

  const path = join(agentHomePath, "AGENTS.md");

  const closeTargetWatcher = () => {
    targetWatcher?.close();
    targetWatcher = undefined;
    watchedTargetDir = undefined;
    watchedTargetBase = undefined;
  };

  const stopTargetPollFallback = () => {
    if (!pollingTargetFallback) return;
    pollingTargetFallback = false;
    unwatchFile(path, schedule);
  };

  const syncFallbackTimers = () => {
    if (signal.aborted) return;
    if (!homeWatcher) {
      if (!recoveryTimer) {
        recoveryTimer = setInterval(() => {
          if (signal.aborted) return;
          attachHomeWatcher();
          void readAndReport();
        }, recoveryPollIntervalMs);
        recoveryTimer.unref();
      }
    } else if (recoveryTimer) {
      clearInterval(recoveryTimer);
      recoveryTimer = undefined;
    }

    if (targetWatchFailed) {
      if (!pollingTargetFallback) {
        pollingTargetFallback = true;
        watchFile(path, { persistent: false, interval: 500 }, schedule);
      }
    } else {
      stopTargetPollFallback();
    }
  };

  const attachHomeWatcher = () => {
    if (signal.aborted || homeWatcher) return;
    // The directory watch sees editors replace the entry, including replacements of a symlink.
    try {
      const watcher = watch(agentHomePath, { persistent: false }, (_event, name) => {
        if (name === null || name === "AGENTS.md") schedule();
      });
      watcher.on("error", () => {
        watcher.close();
        if (homeWatcher === watcher) {
          homeWatcher = undefined;
          syncFallbackTimers();
        }
      });
      homeWatcher = watcher;
    } catch {
      // A missing directory is covered by recovery polling until it returns.
    }
    syncFallbackTimers();
  };

  const syncTargetWatcher = async () => {
    if (signal.aborted) return;
    const entry = await lstat(path).catch(() => null);
    if (signal.aborted) return;
    if (!entry?.isSymbolicLink()) {
      closeTargetWatcher();
      targetWatchFailed = false;
      syncFallbackTimers();
      return;
    }
    const [canonicalHome, resolved] = await Promise.all([
      realpath(agentHomePath).catch(() => null),
      realpath(path).catch(() => null),
    ]);
    if (signal.aborted) return;
    if (!canonicalHome || !resolved) {
      closeTargetWatcher();
      targetWatchFailed = false;
      syncFallbackTimers();
      return;
    }
    const inside = relative(canonicalHome, resolved);
    if (inside === "" || isOutsideRoot(inside)) {
      closeTargetWatcher();
      targetWatchFailed = false;
      syncFallbackTimers();
      return;
    }
    const targetDir = dirname(resolved);
    const targetBase = basename(resolved);
    if (targetWatcher && watchedTargetDir === targetDir && watchedTargetBase === targetBase) {
      targetWatchFailed = false;
      syncFallbackTimers();
      return;
    }
    closeTargetWatcher();
    try {
      const watcher = watch(targetDir, { persistent: false }, (_event, name) => {
        if (name === null || name === targetBase) schedule();
      });
      watcher.on("error", () => {
        watcher.close();
        if (targetWatcher === watcher) {
          targetWatcher = undefined;
          watchedTargetDir = undefined;
          watchedTargetBase = undefined;
          schedule();
        }
      });
      targetWatcher = watcher;
      watchedTargetDir = targetDir;
      watchedTargetBase = targetBase;
      targetWatchFailed = false;
    } catch {
      targetWatchFailed = true;
    }
    syncFallbackTimers();
  };

  const readAndReport = () => {
    reports = reports.then(async () => {
      if (signal.aborted) return;
      await syncTargetWatcher();
      if (signal.aborted) return;
      const result = await readAgentHomeInstructions(agentHomePath).then(
        (read): Result => (read ? { status: "present", text: read.text } : { status: "missing" }),
        (error: unknown): Result => ({
          status: "unusable",
          message: agentInstructionsErrorMessage(error),
        }),
      );
      if (!signal.aborted) await report(result).catch(() => undefined);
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
      closeTargetWatcher();
      stopTargetPollFallback();
    },
    { once: true },
  );
  return readAndReport();
}
