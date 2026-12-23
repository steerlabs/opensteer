import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { readFileSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nodeErrorCode } from "@opensteer/shared/nodeError";
import { withTimeout } from "@opensteer/shared/withTimeout";
import { autoUpdater as nativeUpdater } from "electron";
import { z } from "zod";
import type { ShutdownLog } from "./desktop-shutdown.js";
import { updateInstallStarted } from "./update-install-record.js";

/** The app stays open while an update is prepared, so a slow Mac may take its time. */
export const macUpdatePrepareTimeoutMs = 5 * 60_000;
/**
 * How long after an update began to be prepared an old copy leaves the Mac to the installer. One
 * still running after that is stuck, and the app opens without it: ShipIt replaces nothing while
 * a copy runs.
 */
export const macInstallLimitMs = 15 * 60_000;

/** This app as Squirrel.Mac sees it, or null outside a Mac app bundle. */
export interface MacAppBundle {
  readonly path: string;
  readonly identifier: string;
}

export function readMacAppBundle(executablePath = process.execPath): MacAppBundle | null {
  const contents = path.resolve(executablePath, "../..");
  try {
    const plist = readFileSync(path.join(contents, "Info.plist"), "utf8");
    const identifier = /<key>CFBundleIdentifier<\/key>\s*<string>([\w.-]+)<\/string>/u.exec(plist);
    return identifier ? { path: path.dirname(contents), identifier: identifier[1]! } : null;
  } catch {
    return null;
  }
}

/**
 * Squirrel.Mac's installer, ShipIt, is a launchd job under this name: the person's own, or root's
 * for an app they may not replace themselves.
 */
const installerLabel = (bundle: MacAppBundle) => `${bundle.identifier}.ShipIt`;
const installerDomains = () => [`gui/${process.getuid?.() ?? 0}`, "system"];

/**
 * Whether the installer is waiting for this app to exit, replacing it, or about to try again:
 * launchd restarts one that failed after a pause in which it has no process.
 */
export function macInstallerWorking(bundle: MacAppBundle): boolean {
  return installerDomains().some((domain) => {
    try {
      const job = execFileSync("/bin/launchctl", ["print", `${domain}/${installerLabel(bundle)}`], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 5_000,
      });
      return /^\tstate = (?!not running)/mu.test(job);
    } catch {
      // launchd knows no such job: nothing was handed to the installer since this Mac started.
      return false;
    }
  });
}

/**
 * Waits for this process to exit and the installer to finish, then opens the app if nothing did.
 * With a message a person opened it: they are told why it is not there yet, in a dialog that
 * belongs to `osascript` because ShipIt stops for a running Opensteer, and it comes forward.
 * ShipIt removes the unpacked update once it is installed. One still there was given up, as when
 * an old copy was open for the instant ShipIt looked, so it gets one more go.
 * It asks launchd alone: `ps` can hang for minutes on a Mac busy enough for this to matter.
 */
const reopenScript = `
app=$1 identifier=$2 domain=$3 leaving=$4 limit=$5 message=$6 update=$7
waited=0 dialog=
pause() {
  sleep 0.5
  waited=$((waited + 1))
  if [ "$waited" -eq 2 ] && [ -n "$message" ] && ! /usr/bin/pgrep -xq osascript; then
    /usr/bin/osascript \\
      -e 'on run argv' \\
      -e 'display dialog (item 1 of argv) with title "Opensteer" buttons {"OK"} default button 1 with icon (POSIX file (item 2 of argv))' \\
      -e 'end run' "$message" "$app/Contents/Resources/icon.icns" >/dev/null 2>&1 &
    dialog=$!
  fi
}
working() { /bin/launchctl print "$1/$identifier.ShipIt" 2>/dev/null | /usr/bin/grep '^.state = ' | /usr/bin/grep -qv 'not running'; }
opened() { /bin/launchctl list | /usr/bin/grep -q "^[0-9].*[[:space:]]application\\.$identifier\\.[0-9]"; }
while [ "$waited" -lt "$limit" ] && kill -0 "$leaving" 2>/dev/null; do pause; done
settle() {
  pause
  while [ "$waited" -lt "$limit" ] && { working "$domain" || working system; }; do pause; done
}
settle
if [ -n "$update" ] && [ -d "$update" ] && ! opened; then
  /bin/launchctl kickstart "$domain/$identifier.ShipIt" >/dev/null 2>&1 && settle
fi
[ -z "$dialog" ] || kill "$dialog" 2>/dev/null
[ -n "$message" ] || ! opened || exit 0
exec /usr/bin/open "$app"
`;

export const macInstallMessage =
  "Opensteer is finishing an update. It opens by itself when it’s done.";

const ShipItRequestSchema = z.object({ updateBundleURL: z.url({ protocol: /^file$/u }) });

/** The unpacked update Squirrel last handed to its installer, within Squirrel's own storage. */
function stagedMacUpdate(bundle: MacAppBundle, caches: string): string | null {
  const storage = path.join(caches, installerLabel(bundle));
  try {
    const request = ShipItRequestSchema.parse(
      JSON.parse(readFileSync(path.join(storage, "ShipItState.plist"), "utf8")),
    );
    const update = path.resolve(fileURLToPath(request.updateBundleURL));
    return update.startsWith(`${storage}${path.sep}`) ? update : null;
  } catch {
    return null;
  }
}

const cachesDirectory = () => path.join(homedir(), "Library", "Caches");

/** Brings the app back once this process and the installer are gone, however the install ends. */
export function reopenAfterMacInstall(
  bundle: MacAppBundle,
  options: { readonly message?: string; readonly caches?: string } = {},
): ChildProcess {
  const waiter = spawn(
    "/bin/sh",
    [
      "-c",
      reopenScript,
      "opensteer-reopen",
      bundle.path,
      bundle.identifier,
      installerDomains()[0]!,
      String(process.pid),
      String((macInstallLimitMs / 1_000) * 2),
      options.message ?? "",
      stagedMacUpdate(bundle, options.caches ?? cachesDirectory()) ?? "",
    ],
    { detached: true, stdio: "ignore" },
  );
  waiter.on("error", () => undefined);
  waiter.unref();
  return waiter;
}

/**
 * An old copy opened while the installer is replacing it: it must exit at once, because ShipIt
 * gives the update up when it finds the app running. Runs before anything else starts, and asks
 * launchd only when this copy left an install behind.
 */
export function yieldToMacInstall(options: {
  readonly installRecordPath: string;
  readonly currentVersion: string;
  /** Whether no other copy is open. The installer waits for one that is, so it is the one to show. */
  readonly onlyCopy: () => boolean;
  readonly bundle?: MacAppBundle | null;
  readonly now?: number;
}): boolean {
  const startedAt = updateInstallStarted(options.installRecordPath, options.currentVersion);
  if (startedAt === null) return false;
  const elapsed = (options.now ?? Date.now()) - startedAt;
  if (elapsed < 0 || elapsed >= macInstallLimitMs) return false;
  const bundle = options.bundle ?? readMacAppBundle();
  if (!bundle || !macInstallerWorking(bundle) || !options.onlyCopy()) return false;
  // Without what brings the app back, a person is better off with the old version.
  return reopenAfterMacInstall(bundle, { message: macInstallMessage }).pid !== undefined;
}

/**
 * Squirrel.Mac's side of an install. Preparing unpacks and verifies the downloaded archive and
 * leaves ShipIt waiting for this app to exit; after that ShipIt still copies and checks it once
 * more before it swaps the two. From then on any exit installs, which is why an install called
 * off has to be cancelled.
 *
 * Preparing before quitting is adapted from T3 Code (see THIRD_PARTY_NOTICES.md).
 */
export class MacUpdateInstall {
  readonly #bundle: MacAppBundle;
  readonly #caches: string;
  readonly #log: ShutdownLog;
  /** Squirrel runs one check at a time and cannot be told to stop: the next one waits for it. */
  #last: Promise<unknown> = Promise.resolve();
  #waiter: ChildProcess | null = null;

  constructor(options: {
    readonly bundle: MacAppBundle;
    readonly log: ShutdownLog;
    readonly cachesDirectory?: string;
  }) {
    this.#bundle = options.bundle;
    this.#caches = options.cachesDirectory ?? cachesDirectory();
    this.#log = options.log;
  }

  prepare(): Promise<void> {
    const began = performance.now();
    let abandoned = false;
    const prepared = this.#last.then(() => (abandoned ? undefined : stageWithSquirrel()));
    this.#last = prepared.then(
      // Too late to be used, and armed all the same.
      () => (abandoned ? this.cancel() : undefined),
      () => undefined,
    );
    return withTimeout(prepared, macUpdatePrepareTimeoutMs, {
      timeoutError: () => {
        abandoned = true;
        return new Error("Preparing the desktop update took too long.");
      },
    }).then(() =>
      this.#log("desktop.update.prepared", { elapsedMs: Math.round(performance.now() - began) }),
    );
  }

  /**
   * Takes a prepared update back, at once: ShipIt reads its request again when the app exits, and
   * gives up when the unpacked update is gone. Its job stays, because Squirrel starts it only
   * once in the life of a process and a later update needs it.
   */
  cancel(): void {
    this.#waiter?.kill();
    this.#waiter = null;
    const update = stagedMacUpdate(this.#bundle, this.#caches);
    if (update === null) return;
    const cancelled = `${update}.cancelled`;
    try {
      renameSync(update, cancelled);
    } catch (error) {
      // Gone already, as after an update that installed.
      if (nodeErrorCode(error) !== "ENOENT") this.#log("desktop.update.cancel-failed", {});
      return;
    }
    void rm(cancelled, { force: true, recursive: true }).catch(() => undefined);
  }

  reopen(): void {
    this.#waiter ??= reopenAfterMacInstall(this.#bundle, { caches: this.#caches });
  }
}

/** Hands Squirrel the archive electron-updater serves it, and waits until ShipIt has it. */
function stageWithSquirrel(): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const settle = (finish: () => void) => {
      nativeUpdater.off("update-downloaded", onReady);
      nativeUpdater.off("update-not-available", onUnavailable);
      nativeUpdater.off("error", onError);
      finish();
    };
    const onReady = () => settle(resolve);
    const onError = (error: unknown) =>
      settle(() =>
        reject(error instanceof Error ? error : new Error("Preparing the desktop update failed.")),
      );
    const onUnavailable = () => onError(new Error("The desktop update archive is unavailable."));
    nativeUpdater.once("update-downloaded", onReady);
    nativeUpdater.once("update-not-available", onUnavailable);
    nativeUpdater.once("error", onError);
    try {
      nativeUpdater.checkForUpdates();
    } catch (error) {
      onError(error);
    }
  });
}
