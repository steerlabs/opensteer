import { stat } from "node:fs/promises";
import type { Socket } from "node:net";
import path from "node:path";
import {
  ComputerUseDataGrantSchema,
  computerUseHelperMaxFrameBytes,
  type ComputerUseDataGrant,
  type ComputerUseDataGrants,
} from "@opensteer/protocol";
import {
  createPrivateFileAtomically,
  readPrivateFileText,
} from "@opensteer/shared/atomicPrivateFile";
import { delay } from "@opensteer/shared/delay";
import {
  LengthPrefixedJsonReader,
  encodeLengthPrefixedJson,
} from "@opensteer/shared/lengthPrefixedJson";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { computerUseHelperIdentity } from "../computer-use/helper-install.js";
import {
  computerUseHelperAppPath,
  computerUseHelperBundleId,
  computerUseHelperExecutableName,
  computerUseHelperExecutablePath,
  computerUseHelperLockPath,
  computerUseHelperRoot,
  computerUseHelperSocketPath,
} from "../computer-use/helper-paths.js";
import { connectSignedHelper } from "../signed-helpers/connect.js";
import {
  defaultSignedHelperRun,
  readBundleInfo,
  withSignedHelperLifecycleLock,
  type SignedHelperBundleInfo,
  type SignedHelperProcess,
} from "../signed-helpers/signed-helper.js";

/**
 * Moving to Opensteer Apple Data on a Mac that used the Opensteer Computer Use
 * from before it, once, whichever Opensteer on the Mac updates first.
 *
 * That helper held the person's Contacts, Calendars, Reminders, Automation
 * and Full Disk Access grants, and could send iMessages. Before it is
 * replaced, it is asked which data grants it held, and the answer is kept in
 * its folder, which every Opensteer on this Mac (Stable, Beta, a development
 * build) shares. Then every process still running an older copy of it is
 * quit, its unused data grants are taken out of macOS's lists, and the
 * screen-only copy this app ships takes its place. Each step leaves a file
 * behind, so running this again, from either app, finds the step done.
 */

/** `EarlierIMessageHelper.screenOnlyProtocol` in the Apple Data helper: the first without data. */
export const screenOnlyComputerUseProtocol = 13;

/**
 * The services `tccutil` names for the data grants the earlier helper held.
 * Never Accessibility or Screen Recording: the screen-only helper keeps those
 * under the same bundle ID.
 */
export const earlierDataGrantServices: Readonly<Record<ComputerUseDataGrant, string>> = {
  automation: "AppleEvents",
  calendars: "Calendar",
  contacts: "AddressBook",
  "full-disk-access": "SystemPolicyAllFiles",
  reminders: "Reminders",
};

const recordFileName = "earlier-data-grants.json";
const removedFileName = "earlier-data-grants-removed.json";
const noticedFileName = "earlier-data-grants-noticed";
const maximumRecordBytes = 4 * 1_024;

/** How long asking the earlier helper may take, launching it included. */
const askTimeoutMs = 15_000;
/** How long a process asked to quit has before it is made to. */
const quitGraceMs = 2_000;
const quitPollMs = 50;
const lockTimeoutMs = 15_000;

export function earlierDataGrantsPath(homeDirectory?: string): string {
  return path.join(computerUseHelperRoot(homeDirectory), recordFileName);
}

/** One running copy of the helper and the file its code was mapped from. */
export interface EarlierHelperProcess {
  readonly pid: number;
  /** The inode of the executable the process runs, which outlives a replaced bundle. */
  readonly inode: string;
}

export interface EarlierHelperProcesses {
  /** Every process started from a bundle in the helper's folder. */
  list(): Promise<readonly EarlierHelperProcess[]>;
  /** Whether the process still exists. */
  alive(pid: number): boolean;
  signal(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
}

export interface EarlierHelperUpgradeOptions {
  /** False where this launch runs no native helpers: not a Mac, or a trial. */
  readonly enabled: boolean;
  readonly homeDirectory?: string;
  /** The data grants the earlier helper says it holds, or null when it cannot be asked. */
  readonly askGrants: (installed: SignedHelperBundleInfo) => Promise<ComputerUseDataGrants | null>;
  /** Puts the screen-only helper this app ships in place, launching nothing. */
  readonly install: () => Promise<unknown>;
  /** The executable inode of the helper installed now. */
  readonly installedInode?: () => Promise<string | null>;
  readonly log?: (event: string, fields?: Readonly<Record<string, string>>) => void;
  readonly processes?: EarlierHelperProcesses;
  readonly run?: SignedHelperProcess;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Holds the helper's lifecycle lock, which every install and launch of it holds too. */
  readonly withLock?: <T>(operation: () => Promise<T>) => Promise<T>;
}

/**
 * Runs once per launch, before either new helper starts, and never throws:
 * a Mac this cannot help still gets its helpers, and nothing is asked twice.
 */
export async function upgradeEarlierComputerUseHelper(
  options: EarlierHelperUpgradeOptions,
): Promise<void> {
  if (!options.enabled) return;
  const log = options.log ?? (() => undefined);
  try {
    await upgrade(options);
  } catch (error) {
    log("desktop.apple-data.earlier-helper-failed", {
      message: error instanceof Error ? error.message : "failed",
    });
  }
}

async function upgrade(options: EarlierHelperUpgradeOptions): Promise<void> {
  const home = options.homeDirectory;
  const run = options.run ?? defaultSignedHelperRun;
  const log = options.log ?? (() => undefined);
  const processes = options.processes ?? systemHelperProcesses(home, run);
  const withLock = options.withLock ?? ((operation) => withComputerUseLock(home, operation));
  const installedInode = options.installedInode ?? (() => helperExecutableInode(home));

  const installed = await readBundleInfo(run, computerUseHelperAppPath(home));
  const earlier =
    installed !== null && (installed.protocolVersion ?? 0) < screenOnlyComputerUseProtocol;
  // Asked before anything is quit or replaced, and only while nothing was recorded: the
  // first Opensteer to update is the one that can still ask.
  let asked: readonly ComputerUseDataGrant[] | null = null;
  if (earlier && (await readEarlierDataGrants(home)) === null) {
    const grants = await options.askGrants(installed).catch((error: unknown) => {
      log("desktop.apple-data.earlier-grants-unread", {
        message: error instanceof Error ? error.message : "failed",
      });
      return null;
    });
    asked = grants === null ? null : grantedOnly(grants);
  }

  const recorded = asked ?? (await readEarlierDataGrants(home));
  const needsRemoval = recorded !== null && !(await exists(removedPath(home)));
  // The common launch: nothing old installed, nothing to clear, so the lock is
  // taken only when an older process is actually running.
  const stale = await olderProcesses(processes, earlier ? null : await installedInode());
  if (!earlier && !needsRemoval && asked === null && stale.length === 0) return;

  await withLock(async () => {
    if (asked !== null) {
      await createPrivateFileAtomically(
        earlierDataGrantsPath(home),
        `${JSON.stringify({ grants: asked })}\n`,
      );
      log("desktop.apple-data.earlier-grants-recorded", { grants: asked.join(",") || "none" });
    }
    // Read again under the lock: another Opensteer may have replaced the helper since.
    const current = await readBundleInfo(run, computerUseHelperAppPath(home));
    const currentIsEarlier =
      current !== null && (current.protocolVersion ?? 0) < screenOnlyComputerUseProtocol;
    await quit(
      await olderProcesses(processes, currentIsEarlier ? null : await installedInode()),
      processes,
      options.sleep ?? delay,
      log,
    );
    const grants = await readEarlierDataGrants(home);
    if (grants !== null && !(await exists(removedPath(home)))) {
      await createPrivateFileAtomically(
        removedPath(home),
        `${JSON.stringify(await removeEarlierDataGrants(run, log))}\n`,
      );
    }
  });
  // An Opensteer that has not updated can no longer start the earlier helper's bytes.
  if (earlier) await options.install();
}

/**
 * Takes every data grant the earlier helper's bundle ID holds out of macOS's
 * lists, so only Opensteer Apple Data is listed. `tccutil` changes only this
 * user's decisions without an administrator; a service it refuses is left as
 * it is and said so in the log.
 */
async function removeEarlierDataGrants(
  run: SignedHelperProcess,
  log: (event: string, fields?: Readonly<Record<string, string>>) => void,
): Promise<Readonly<Record<string, "removed" | "refused">>> {
  const outcome: Record<string, "removed" | "refused"> = {};
  for (const service of Object.values(earlierDataGrantServices)) {
    outcome[service] = await run("/usr/bin/tccutil", [
      "reset",
      service,
      computerUseHelperBundleId,
    ]).then(
      () => "removed" as const,
      (error: unknown) => {
        log("desktop.apple-data.earlier-grant-kept", {
          message: error instanceof Error ? error.message : "refused",
          service,
        });
        return "refused" as const;
      },
    );
  }
  return outcome;
}

/** Older is any copy whose code is not the installed screen-only helper's; all, while that is old. */
async function olderProcesses(
  processes: EarlierHelperProcesses,
  currentInode: string | null,
): Promise<readonly EarlierHelperProcess[]> {
  return (await processes.list()).filter(({ inode }) => inode !== currentInode);
}

/**
 * Asked first, as `SIGTERM` asks, then made to after a short bound. A send
 * cut short is not sent twice: the helper records each delivery before it
 * asks Messages, and that record moved to Opensteer Apple Data.
 */
async function quit(
  stale: readonly EarlierHelperProcess[],
  processes: EarlierHelperProcesses,
  sleep: (ms: number) => Promise<void>,
  log: (event: string, fields?: Readonly<Record<string, string>>) => void,
): Promise<void> {
  if (stale.length === 0) return;
  const waitFor = async (limitMs: number): Promise<boolean> => {
    for (let waited = 0; ; waited += quitPollMs) {
      if (stale.every(({ pid }) => !processes.alive(pid))) return true;
      if (waited >= limitMs) return false;
      await sleep(quitPollMs);
    }
  };
  for (const { pid } of stale) processes.signal(pid, "SIGTERM");
  if (!(await waitFor(quitGraceMs))) {
    for (const { pid } of stale) if (processes.alive(pid)) processes.signal(pid, "SIGKILL");
    await waitFor(quitGraceMs);
  }
  log("desktop.apple-data.earlier-helper-quit", {
    pids: stale.map(({ pid }) => String(pid)).join(","),
  });
}

/** The grants recorded from the earlier helper, or null when none were. */
export async function readEarlierDataGrants(
  homeDirectory?: string,
): Promise<readonly ComputerUseDataGrant[] | null> {
  const text = await readRecordFile(earlierDataGrantsPath(homeDirectory));
  if (text === undefined) return null;
  try {
    const parsed = JSON.parse(text) as { readonly grants?: unknown };
    return Array.isArray(parsed.grants)
      ? parsed.grants.flatMap((grant) => {
          const known = ComputerUseDataGrantSchema.safeParse(grant);
          return known.success ? [known.data] : [];
        })
      : [];
  } catch {
    return [];
  }
}

/**
 * The recorded grants Opensteer Apple Data does not hold yet, once: empty
 * after the person closed the notice, or on a Mac that never used Apple data.
 */
export async function earlierDataGrantsToNotice(options: {
  readonly homeDirectory?: string;
  readonly dataGrants: () => Promise<ComputerUseDataGrants>;
}): Promise<readonly ComputerUseDataGrant[]> {
  const recorded = await readEarlierDataGrants(options.homeDirectory);
  if (recorded === null || recorded.length === 0) return [];
  if (await exists(noticedPath(options.homeDirectory))) return [];
  const grants = await options.dataGrants();
  const missing = recorded.filter((grant) => grants[grant] !== "granted");
  // Nothing missing settles it as surely as the person closing it.
  if (missing.length === 0) await markEarlierDataGrantsNoticed(options.homeDirectory);
  return missing;
}

/** The person closed the notice: no Opensteer on this Mac shows it again. */
export async function markEarlierDataGrantsNoticed(homeDirectory?: string): Promise<void> {
  await createPrivateFileAtomically(noticedPath(homeDirectory), "");
}

function grantedOnly(grants: ComputerUseDataGrants): readonly ComputerUseDataGrant[] {
  return ComputerUseDataGrantSchema.options.filter((grant) => grants[grant] === "granted");
}

function removedPath(homeDirectory?: string): string {
  return path.join(computerUseHelperRoot(homeDirectory), removedFileName);
}

function noticedPath(homeDirectory?: string): string {
  return path.join(computerUseHelperRoot(homeDirectory), noticedFileName);
}

async function readRecordFile(file: string): Promise<string | undefined> {
  const invalid = () => new Error("The earlier helper's record is unreadable.");
  return await readPrivateFileText(file, maximumRecordBytes, { exposed: invalid, invalid }).catch(
    () => undefined,
  );
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch (error) {
    if (nodeErrorCode(error) === "ENOENT") return false;
    throw error;
  }
}

async function withComputerUseLock<T>(
  homeDirectory: string | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  return await withSignedHelperLifecycleLock(
    {
      deadline: { at: Date.now() + lockTimeoutMs },
      identity: computerUseHelperIdentity,
      lockPath: computerUseHelperLockPath(homeDirectory),
    },
    operation,
  );
}

async function helperExecutableInode(homeDirectory?: string): Promise<string | null> {
  try {
    const metadata = await stat(
      computerUseHelperExecutablePath(computerUseHelperAppPath(homeDirectory)),
      {
        bigint: true,
      },
    );
    return metadata.ino.toString();
  } catch {
    return null;
  }
}

/**
 * The processes started from the helper's folder, read with `ps` and `lsof`.
 * `ps` gives the path each was launched from, which stays the canonical path
 * after its bundle is replaced; `lsof` gives the inode of the executable it
 * really maps, which is the old file for as long as the process runs.
 */
export function systemHelperProcesses(
  homeDirectory: string | undefined,
  run: SignedHelperProcess = defaultSignedHelperRun,
): EarlierHelperProcesses {
  const root = `${computerUseHelperRoot(homeDirectory)}${path.sep}`;
  const suffix = `${path.sep}${path.join("Contents", "MacOS", computerUseHelperExecutableName)}`;
  return {
    list: async () => {
      const table = await run("/bin/ps", ["-axww", "-o", "pid=,comm="]);
      const candidates = parseProcessTable(table).filter(
        ({ command, pid }) =>
          pid !== process.pid && command.startsWith(root) && command.endsWith(suffix),
      );
      const found: EarlierHelperProcess[] = [];
      for (const { pid } of candidates) {
        const inode = await run("/usr/sbin/lsof", [
          "-a",
          "-p",
          String(pid),
          "-d",
          "txt",
          "-Fi",
        ]).then(firstInode, () => null);
        // Gone since `ps` looked: nothing to quit.
        if (inode !== null) found.push({ inode, pid });
      }
      return found;
    },
    alive: (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch (error) {
        return nodeErrorCode(error) === "EPERM";
      }
    },
    signal: (pid, signal) => {
      try {
        process.kill(pid, signal);
      } catch (error) {
        if (nodeErrorCode(error) !== "ESRCH") throw error;
      }
    },
  };
}

export function parseProcessTable(
  table: string,
): readonly { readonly pid: number; readonly command: string }[] {
  return table.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(.+?)\s*$/u.exec(line);
    if (!match?.[1] || !match[2]) return [];
    const pid = Number(match[1]);
    return Number.isSafeInteger(pid) && pid > 0 ? [{ command: match[2], pid }] : [];
  });
}

/** The executable is the first text mapping `lsof` lists. */
function firstInode(output: string): string | null {
  const line = output.split("\n").find((entry) => /^i\d+$/u.test(entry));
  return line ? line.slice(1) : null;
}

/**
 * Asks the earlier helper, launching it if it is not running, for the data
 * grants it holds, over its own socket with the codec it always spoke. It
 * answers only after `hello` at a protocol it speaks, which is the one its
 * bundle declares. Null when there is nobody to ask.
 */
export async function askEarlierHelperGrants(options: {
  /** This app's screen-only helper, whose `--verify-peer` checks the earlier one too. */
  readonly bundledAppPath: string;
  readonly clientVersion: string;
  readonly homeDirectory?: string;
  readonly installed: SignedHelperBundleInfo;
  readonly run?: SignedHelperProcess;
  readonly teamId: string | null;
}): Promise<ComputerUseDataGrants | null> {
  const { homeDirectory, installed } = options;
  if (installed.protocolVersion === null) return null;
  const deadline = { at: Date.now() + askTimeoutMs };
  const socket = await connectSignedHelper({
    bundledAppPath: options.bundledAppPath,
    cancelled: () => false,
    deadline,
    identity: computerUseHelperIdentity,
    installed: {
      launchFreshInstance: false,
      path: computerUseHelperAppPath(homeDirectory),
      protocolVersion: installed.protocolVersion,
    },
    lockPath: computerUseHelperLockPath(homeDirectory),
    ...(options.run === undefined ? {} : { run: options.run }),
    socketPath: computerUseHelperSocketPath(homeDirectory),
    teamId: options.teamId,
  });
  if (!socket) return null;
  try {
    return await withTimeout(
      exchangeForGrants(socket, installed.protocolVersion, options.clientVersion),
      Math.max(1, deadline.at - Date.now()),
      { timeoutError: () => new Error("The earlier helper did not answer in time.") },
    );
  } finally {
    socket.destroy();
  }
}

async function exchangeForGrants(
  socket: Socket,
  protocolVersion: number,
  clientVersion: string,
): Promise<ComputerUseDataGrants | null> {
  const reader = new LengthPrefixedJsonReader(computerUseHelperMaxFrameBytes);
  // Only after hello is answered: the first frame on a connection must be hello.
  const statusRequest = { id: 2, method: "data.status", params: {} };
  const answer = new Promise<ComputerUseDataGrants | null>((resolve, reject) => {
    socket.on("data", (chunk: Buffer) => {
      try {
        for (const frame of reader.push(chunk)) {
          const reply = frame as { readonly id?: unknown; readonly result?: unknown };
          if (reply.id === 1) {
            if (reply.result === undefined) reject(new Error("The earlier helper refused hello."));
            else
              socket.write(encodeLengthPrefixedJson(statusRequest, computerUseHelperMaxFrameBytes));
          } else if (reply.id === 2) {
            resolve(readGrants(reply.result));
          }
        }
      } catch (error) {
        reject(error instanceof Error ? error : new Error("unreadable answer"));
      }
    });
    socket.once("close", () => reject(new Error("The earlier helper closed the connection.")));
    socket.once("error", reject);
  });
  socket.resume();
  socket.write(
    encodeLengthPrefixedJson(
      { id: 1, method: "hello", params: { clientVersion, protocolVersion } },
      computerUseHelperMaxFrameBytes,
    ),
  );
  return await answer;
}

/** Read leniently: an older helper may know fewer grants, and those it does not name were not held. */
function readGrants(result: unknown): ComputerUseDataGrants | null {
  if (typeof result !== "object" || result === null) return null;
  const grants = (result as { readonly grants?: unknown }).grants;
  if (typeof grants !== "object" || grants === null) return null;
  const read = grants as Readonly<Record<string, unknown>>;
  return Object.fromEntries(
    ComputerUseDataGrantSchema.options.map((grant) => [
      grant,
      read[grant] === "granted" ? "granted" : "denied",
    ]),
  ) as ComputerUseDataGrants;
}
