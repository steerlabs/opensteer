// Adapted from T3 Code (MIT): apps/desktop/src/app/DesktopExitChildren.ts. See THIRD_PARTY_NOTICES.md.
// Runs synchronously in the process "exit" event, where nothing asynchronous completes.
import { readdirSync, readFileSync } from "node:fs";

/** SIGTERM, then this long for children to stop, then SIGKILL. */
const terminateGraceMs = 5_000;
const killWaitMs = 1_000;

function readProc(file: string): string | undefined {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return undefined;
  }
}

/** Chromium starts helpers from its own threads, so each thread's children are read. */
function childPids(pid: number): readonly number[] {
  let tasks: readonly string[];
  try {
    tasks = readdirSync(`/proc/${pid}/task`);
  } catch {
    return [];
  }
  return tasks.flatMap((task) =>
    (readProc(`/proc/${pid}/task/${task}/children`) ?? "")
      .split(" ")
      .filter((value) => value.trim() !== "")
      .map(Number),
  );
}

/** A zygote rewrites its argv into one space-separated title. */
function isZygote(pid: number): boolean {
  return (readProc(`/proc/${pid}/cmdline`) ?? "")
    .replaceAll("\0", " ")
    .split(" ")
    .includes("--type=zygote");
}

/** A zombie has already released its memory mappings, and with them the mount. */
function isRunning(pid: number): boolean {
  const stat = readProc(`/proc/${pid}/stat`);
  if (stat === undefined) return false;
  const state = stat.charAt(stat.lastIndexOf(")") + 2);
  return state !== "Z" && state !== "X";
}

function signal(pids: readonly number[], name: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, name);
    } catch {
      // Already gone.
    }
  }
}

function waitUntilStopped(pids: readonly number[], maxMs: number): readonly number[] {
  const tick = new Int32Array(new SharedArrayBuffer(4));
  let running = pids.filter(isRunning);
  for (let waited = 0; waited < maxMs && running.length > 0; waited += 10) {
    Atomics.wait(tick, 0, 0, 10);
    running = running.filter(isRunning);
  }
  return running;
}

/**
 * Stops the main process's children while it still holds the AppImage mounted: the image unmounts
 * the moment main exits, and a child still running from it then dies with SIGBUS. Returns the pids
 * that needed SIGKILL.
 */
export function stopChildProcessesBeforeExit(pid: number): readonly number[] {
  const children = childPids(pid);
  signal(children, "SIGTERM");
  const survivors = waitUntilStopped(children, terminateGraceMs);
  signal(survivors, "SIGKILL");
  waitUntilStopped(survivors, killWaitMs);
  return survivors;
}

/**
 * Chromium's zygotes exit only after main does, so from an AppImage they outlive the mount even on
 * an orderly quit and keep it from unmounting. Kills them while main still holds it.
 */
export function stopZygotesBeforeExit(pid: number): void {
  const zygotes = childPids(pid).filter(isZygote);
  signal(zygotes, "SIGKILL");
  waitUntilStopped(zygotes, killWaitMs);
}

/**
 * What an AppImage does as its main process exits: every child stopped when the quit did not
 * settle them (a forced quit, or Electron exiting without one), and Chromium's zygotes always.
 * A settled quit leaves the rest alone: an updater or a relaunch may be a child by then.
 */
export function stopAppImageChildrenAtExit(pid: number, settled: boolean): void {
  if (!settled) stopChildProcessesBeforeExit(pid);
  stopZygotesBeforeExit(pid);
}
