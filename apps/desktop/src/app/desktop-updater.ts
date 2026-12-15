import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { access, copyFile, link, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { app, autoUpdater as nativeUpdater, powerMonitor } from "electron";
import { AppImageUpdater, DebUpdater, autoUpdater } from "electron-updater";
import {
  DesktopUpdateChannelSchema,
  type DesktopUpdateChannel,
  type DesktopUpdateMode,
  type DesktopUpdateState,
  type DesktopUpdateUnavailableReason,
} from "@opensteer/protocol/desktop";
import type { DesktopUpdates } from "../config.js";
import type { DesktopUpdateHandoffControls, ShutdownLog } from "./desktop-shutdown.js";
import {
  readNotAppliedUpdate,
  recordUpdateInstall,
  recordUpdateInstallFailed,
} from "./update-install-record.js";
import { z } from "zod";

/**
 * Hands a locally downloaded update to Squirrel.Mac after clean desktop shutdown.
 * Registers `update-downloaded` before `quitAndInstall()` so `markArmed()` runs
 * before MacUpdater invokes Squirrel's quit-and-install. Windows and Linux install
 * from the downloaded installer or package instead: see `handOffInstallerUpdate`.
 */
export async function handOffDesktopUpdate(options: {
  readonly isReady: () => boolean;
  readonly verifyArchive?: () => Promise<boolean>;
  readonly destroyWindows: () => void;
  readonly controls: DesktopUpdateHandoffControls;
}): Promise<void> {
  if (!options.isReady()) throw new Error("The desktop update is no longer ready.");
  if (options.verifyArchive && !(await options.verifyArchive()))
    throw new Error("The desktop update archive is no longer available.");
  if (process.platform !== "darwin") return handOffInstallerUpdate(options);
  await new Promise<void>((_resolve, reject) => {
    if (!options.isReady()) {
      reject(new Error("The desktop update is no longer ready."));
      return;
    }
    options.destroyWindows();
    const onError = (error: unknown) => {
      nativeUpdater.off("update-downloaded", onArmed);
      reject(error instanceof Error ? error : new Error("Native update handoff failed."));
    };
    const onArmed = () => {
      nativeUpdater.off("error", onError);
      options.controls.markArmed();
    };
    nativeUpdater.once("error", onError);
    nativeUpdater.once("update-downloaded", onArmed);
    try {
      autoUpdater.quitAndInstall();
    } catch (error) {
      nativeUpdater.off("error", onError);
      nativeUpdater.off("update-downloaded", onArmed);
      reject(error);
    }
  });
}

/**
 * electron-updater's Windows and Linux updaters start the install themselves, then announce
 * `before-quit-for-update` on Electron's autoUpdater and quit; a failure before that arrives as
 * their "error" event. The person already asked to restart, so the install is silent and the
 * new version starts when it finishes.
 */
async function handOffInstallerUpdate(options: {
  readonly isReady: () => boolean;
  readonly destroyWindows: () => void;
  readonly controls: DesktopUpdateHandoffControls;
}): Promise<void> {
  await new Promise<void>((_resolve, reject) => {
    if (!options.isReady()) {
      reject(new Error("The desktop update is no longer ready."));
      return;
    }
    options.destroyWindows();
    const stopListening = () => {
      autoUpdater.off("error", onError);
      nativeUpdater.off("before-quit-for-update", onArmed);
    };
    const onError = (error: unknown) => {
      stopListening();
      reject(error instanceof Error ? error : new Error("Desktop update install failed."));
    };
    const onArmed = () => {
      stopListening();
      options.controls.markArmed();
    };
    autoUpdater.once("error", onError);
    nativeUpdater.once("before-quit-for-update", onArmed);
    installDownloadedUpdate(options.controls).catch(onError);
  });
}

async function installDownloadedUpdate(controls: DesktopUpdateHandoffControls): Promise<void> {
  if (autoUpdater instanceof DebUpdater) return installDebInBackground(autoUpdater, controls);
  if (autoUpdater instanceof AppImageUpdater) relaunchWithoutInheritedDescriptors(autoUpdater);
  autoUpdater.quitAndInstall(true, true);
}

type SpawnLog = (command: string, args?: string[], ...rest: unknown[]) => Promise<boolean>;

/**
 * Electron holds the AppImage runtime's keepalive pipe and some files without O_CLOEXEC, and a
 * relaunched AppImage inherits them, so the old runtime and its FUSE mount never exit. bash
 * (AppRun already needs it; dash cannot close multi-digit descriptors) closes them before it
 * execs the new AppImage. `-p` keeps BASH_ENV and exported functions out of this helper only.
 */
const closeInheritedDescriptorsThenExec =
  'for fd in /proc/self/fd/*; do fd=${fd##*/}; case $fd in *[!0-9]*|[012]) ;; *) eval "exec $fd>&-" ;; esac; done; exec "$@"';

function relaunchWithoutInheritedDescriptors(updater: AppImageUpdater): void {
  const spawnLog = (AppImageUpdater.prototype as unknown as { spawnLog: SpawnLog }).spawnLog;
  (updater as unknown as { spawnLog: SpawnLog }).spawnLog = function (command, args = [], ...rest) {
    return spawnLog.call(
      this,
      "bash",
      ["-p", "-c", closeInheritedDescriptorsThenExec, command, command, ...args],
      ...rest,
    );
  };
}

/** The DebUpdater internals the background install reuses, as electron-updater 6.8 has them. */
interface DebUpdaterInternals {
  readonly installerPath: string | null;
  readonly downloadedUpdateHelper: {
    readonly downloadedFileInfo: unknown;
    readonly file?: string | null;
  } | null;
  quitAndInstallCalled: boolean;
  readonly app: { relaunch(): void };
  readonly _logger: { warn(message: string): void };
  hasCommand(command: string): boolean;
  detectPackageManager(managers: string[]): string;
  runCommandWithSudoIfNeeded(commandWithArgs: string[]): string;
  spawnSyncLog(command: string, args?: string[], environment?: object): string;
  sanitizeEnvPath(environmentPath: string): string;
  doInstall(options: { readonly isForceRunAfter: boolean }): boolean;
}

const execFileAsync = promisify(execFile);
const debInstallHandoffTimeoutMs = 10 * 60_000;
const debCommandStderrLimitBytes = 16 * 1024;

class DebCommandError extends Error {
  readonly code: number | null;
  readonly stderr: string;

  constructor(code: number | null, stderr: string) {
    super(`The package install exited with code ${code}.`);
    this.name = "DebCommandError";
    this.code = code;
    this.stderr = stderr;
  }
}

/**
 * Whether a failed `dpkg -i` should be followed by `apt-get install -f -y`.
 * Auth dismissal (`pkexec` 126/127), missing files, or general command errors must
 * NOT trigger `apt-get install -f -y` (which can exit 0 without installing anything).
 */
export function shouldRepairDebDependencies(code: number | null, stderr: string): boolean {
  if (code !== 1) return false;
  return /dependency problems|depends on|unmet dependencies|unconfigured/iu.test(stderr);
}

/** Parses `dpkg-query -W -f=${Status}\t${Version}` output and verifies the expected version is installed. */
export function isDebVersionInstalled(dpkgQueryOutput: string, expectedVersion: string): boolean {
  const [status = "", installedVersion = ""] = dpkgQueryOutput.trim().split("\t");
  return (
    status.trim() === "install ok installed" && installedVersion.trim() === expectedVersion.trim()
  );
}

/**
 * Returns the unescaped filesystem path for `dpkg-deb` verification.
 * `LinuxUpdater.installerPath` backslash-escapes spaces and shell metacharacters for
 * `shell: true` installs; raw `execFile` calls must read `downloadedUpdateHelper.file`.
 */
export function rawDebInstallerPath(
  updater: Pick<DebUpdaterInternals, "installerPath" | "downloadedUpdateHelper">,
): string | null {
  const unescaped = updater.downloadedUpdateHelper?.file;
  if (typeof unescaped === "string" && unescaped.length > 0) return unescaped;
  return updater.installerPath;
}

/** Prepends `env LC_ALL=C LANG=C` so `dpkg`/`apt-get` stderr stays English even across pkexec/sudo. */
export function withCLocaleCommand(commandWithArgs: readonly string[]): string[] {
  return ["env", "LC_ALL=C", "LANG=C", ...commandWithArgs];
}

async function verifyInstalledDebPackage(installerPath: string): Promise<void> {
  const cLocaleEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
  const { stdout: debMeta } = await execFileAsync(
    "dpkg-deb",
    ["-f", installerPath, "Package", "Version"],
    { timeout: 10_000, env: cLocaleEnv },
  );
  const packageName = /^Package:\s*(.+)$/mu.exec(debMeta)?.[1]?.trim();
  const expectedVersion = /^Version:\s*(.+)$/mu.exec(debMeta)?.[1]?.trim();
  if (!packageName || !expectedVersion) {
    throw new Error("Could not read package metadata from the downloaded .deb update.");
  }
  const { stdout: installed } = await execFileAsync(
    "dpkg-query",
    ["-W", "-f=${Status}\\t${Version}", packageName],
    { timeout: 10_000, env: cLocaleEnv },
  );
  if (!isDebVersionInstalled(installed, expectedVersion)) {
    throw new Error(
      `The .deb update did not install ${packageName} ${expectedVersion} (${installed.trim() || "not installed"}).`,
    );
  }
}

/**
 * DebUpdater runs pkexec or sudo and dpkg through spawnSync, which freezes the main process for
 * the whole polkit prompt and install. This resolves the exact command it would run (its sudo
 * choice, quoting and PATH) and runs that in the background instead.
 */
function runWithSudoInBackground(
  updater: DebUpdaterInternals,
  commandWithArgs: string[],
): Promise<void> {
  let resolved: { readonly command: string; readonly args: string[] } | undefined;
  updater.spawnSyncLog = function (command, args = [], environment) {
    if (command === "command")
      return DebUpdater.prototype["spawnSyncLog" as keyof DebUpdater].call(
        this,
        command,
        args,
        environment,
      ) as string;
    resolved = { command, args };
    return "";
  };
  try {
    updater.runCommandWithSudoIfNeeded(withCLocaleCommand(commandWithArgs));
  } finally {
    delete (updater as Partial<DebUpdaterInternals>).spawnSyncLog;
  }
  if (!resolved) return Promise.reject(new Error("The package install command is unavailable."));
  const { command, args } = resolved;
  return new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(command, args, {
      env: {
        ...process.env,
        LC_ALL: "C",
        LANG: "C",
        PATH: updater.sanitizeEnvPath(process.env.PATH ?? ""),
      },
      shell: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderrBytes >= debCommandStderrLimitBytes) return;
      const slice = chunk.subarray(0, debCommandStderrLimitBytes - stderrBytes);
      stderrChunks.push(slice);
      stderrBytes += slice.byteLength;
    });
    child.once("error", rejectPromise);
    child.once("close", (status) => {
      if (status === 0) resolvePromise();
      else rejectPromise(new DebCommandError(status, Buffer.concat(stderrChunks).toString("utf8")));
    });
  });
}

async function installDebInBackground(
  debUpdater: DebUpdater,
  controls?: DesktopUpdateHandoffControls,
): Promise<void> {
  const updater = debUpdater as unknown as DebUpdaterInternals;
  if (updater.quitAndInstallCalled) throw new Error("The desktop update is already installing.");
  const installerPath = updater.installerPath;
  const rawPath = rawDebInstallerPath(updater);
  if (
    installerPath === null ||
    rawPath === null ||
    updater.downloadedUpdateHelper?.downloadedFileInfo == null
  )
    throw new Error("The desktop update package is no longer available.");
  if (!updater.hasCommand("dpkg") && !updater.hasCommand("apt"))
    throw new Error("Neither dpkg nor apt is available to install the desktop update.");
  // Record only the first command: this runner never throws, so upstream's fallback never runs.
  let install: string[] | undefined;
  DebUpdater.installWithCommandRunner(
    updater.detectPackageManager(["dpkg", "apt"]) as "dpkg" | "apt",
    installerPath,
    (commandWithArgs) => {
      install ??= commandWithArgs;
    },
    updater._logger as never,
  );
  if (!install) throw new Error("The desktop update package has no install command.");
  const command = install;
  controls?.extendHandoff?.(debInstallHandoffTimeoutMs);
  updater.quitAndInstallCalled = true;
  try {
    await runWithSudoInBackground(updater, command).catch((error: unknown) => {
      if (
        command[0] !== "dpkg" ||
        !(error instanceof DebCommandError) ||
        !shouldRepairDebDependencies(error.code, error.stderr)
      ) {
        throw error;
      }
      updater._logger.warn(
        "dpkg reported unmet dependencies for the update; repairing dependencies with apt-get",
      );
      return runWithSudoInBackground(updater, ["apt-get", "install", "-f", "-y"]);
    });
    await verifyInstalledDebPackage(rawPath);
  } finally {
    updater.quitAndInstallCalled = false;
  }
  // The package is verified installed: electron-updater's own quitAndInstall relaunches and quits.
  updater.doInstall = function ({ isForceRunAfter }) {
    if (isForceRunAfter) this.app.relaunch();
    return true;
  };
  try {
    debUpdater.quitAndInstall(true, true);
  } finally {
    delete (updater as Partial<DebUpdaterInternals>).doInstall;
  }
}

/** How this Linux copy was installed, as electron-updater decides which updater to load. */
function linuxUpdatePackage(): "appimage" | "deb" | null {
  if (process.env.APPIMAGE) return "appimage";
  try {
    const packageType = readFileSync(path.join(process.resourcesPath, "package-type"), "utf8");
    return packageType.trim() === "deb" ? "deb" : null;
  } catch {
    return null;
  }
}

/** The release platforms that update themselves, as `desktop-update-policy.ts` stages them. */
const updatingPlatforms = new Set(["darwin/arm64", "win32/x64", "linux/x64"]);

/** Why this copy cannot update itself, or null when it can. */
export function desktopUpdateUnavailableReason(input: {
  readonly packaged: boolean;
  readonly platform: NodeJS.Platform;
  readonly architecture: string;
  readonly hasFeed: boolean;
  readonly inApplicationsFolder: () => boolean;
  readonly linuxPackage: () => "appimage" | "deb" | null;
}): DesktopUpdateUnavailableReason | null {
  if (input.platform === "darwin") {
    // Preserve exact pre-existing macOS unavailable-reason classifications.
    if (!input.packaged || input.architecture !== "arm64" || !input.hasFeed) return "unsupported";
    if (!input.inApplicationsFolder()) return "outside-applications";
    return null;
  }
  if (!input.packaged) return "development";
  if (!updatingPlatforms.has(`${input.platform}/${input.architecture}`)) return "unsupported";
  if (!input.hasFeed) return "policy";
  if (input.platform === "linux" && input.linuxPackage() === null)
    return "linux-package-unsupported";
  return null;
}

export interface DesktopUpdateAction {
  check(): Promise<DesktopUpdateState>;
  setChannel(channel: DesktopUpdateChannel): Promise<DesktopUpdateState>;
  download(targetVersion: string): Promise<void>;
  restart(install: () => Promise<void>): Promise<void>;
}

export const desktopUpdateFirstCheckMs = 15_000;
export const desktopUpdateCheckIntervalMs = 60 * 60_000;
export const desktopUpdateResumeDelayMs = 15_000;
export const desktopUpdateResumeCooldownMs = 5 * 60_000;

const NativeUpdateErrorSchema = z.object({
  domain: z.string().optional(),
  message: z.string().optional(),
});

const DownloadedUpdateInfoSchema = z.object({
  version: z.string().min(1).optional(),
  downloadedFile: z.string().min(1).optional(),
});

const SemverCorePattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;
const SemverPrereleaseIdentifierPattern = /^(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)$/u;
const SemverBuildMetadataPattern = /^[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/u;
const NumericIdentifierPattern = /^(?:0|[1-9]\d*)$/u;

/** SemVer 2.0.0 comparison matching node-semver's strict grammar, trimming, and optional single leading `v`. */
function compareSemver(left: string, right: string): number | null {
  const parse = (raw: string) => {
    const trimmed = raw.trim().replace(/^v/u, "");
    const plus = trimmed.indexOf("+");
    let withoutBuild = trimmed;
    if (plus !== -1) {
      const build = trimmed.slice(plus + 1);
      if (!SemverBuildMetadataPattern.test(build)) return null;
      withoutBuild = trimmed.slice(0, plus);
    }
    const dash = withoutBuild.indexOf("-");
    const coreText = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
    const preText = dash === -1 ? "" : withoutBuild.slice(dash + 1);
    const core = SemverCorePattern.exec(coreText);
    if (!core) return null;
    const prerelease = preText ? preText.split(".") : [];
    if (
      dash !== -1 &&
      (prerelease.length === 0 ||
        prerelease.some((part) => !SemverPrereleaseIdentifierPattern.test(part)))
    )
      return null;
    return {
      major: Number(core[1]),
      minor: Number(core[2]),
      patch: Number(core[3]),
      prerelease,
    };
  };
  const a = parse(left);
  const b = parse(right);
  if (!a || !b) return null;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const shared = Math.min(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < shared; index += 1) {
    const leftPart = a.prerelease[index]!;
    const rightPart = b.prerelease[index]!;
    if (leftPart === rightPart) continue;
    const leftNumeric = NumericIdentifierPattern.test(leftPart);
    const rightNumeric = NumericIdentifierPattern.test(rightPart);
    if (leftNumeric && rightNumeric) return Number(leftPart) - Number(rightPart);
    if (leftNumeric) return -1;
    if (rightNumeric) return 1;
    return leftPart < rightPart ? -1 : 1;
  }
  return a.prerelease.length - b.prerelease.length;
}

/** True only when both parse as valid SemVer and `candidate` is strictly greater than `baseline`. */
function supersedesVersion(candidate: string, baseline: string): boolean {
  const compared = compareSemver(candidate, baseline);
  return compared !== null && compared > 0;
}

/** True only when both parse as valid SemVer and `candidate >= minimum`. */
function meetsMinimumVersion(candidate: string, minimum: string): boolean {
  const compared = compareSemver(candidate, minimum);
  return compared !== null && compared >= 0;
}

/** True when two version strings represent the same SemVer release (or identical string). */
function sameVersion(left: string, right: string): boolean {
  const compared = compareSemver(left, right);
  return compared === null ? left.trim() === right.trim() : compared === 0;
}

/** A fixed cause for the log; native messages carry URLs and local paths. */
function updateFailureReason(error: unknown): "downgrade" | "other" | "signature" {
  const parsed = NativeUpdateErrorSchema.safeParse(error);
  if (!parsed.success) return "other";
  // Squirrel.Mac's designated-requirement check for the downloaded bundle.
  if (parsed.data.domain === "SQRLCodeSignatureErrorDomain") return "signature";
  const message = parsed.data.message ?? "";
  // The NSIS updater's Authenticode publisher check for the downloaded installer.
  if (message.includes("is not signed by the application owner")) return "signature";
  // Squirrel.Mac's ElectronSquirrelPreventDowngrades refusal for an older bundle.
  if (
    message.includes("ElectronSquirrelPreventDowngrades") &&
    message.includes("appears to be a downgrade")
  )
    return "downgrade";
  return "other";
}

/**
 * Checks on its own; downloads and restarts only when the person asks.
 * Downloads stay local until an explicit restart-to-update handoff succeeds, so
 * plain quits never install, newer releases can supersede a stale download, and
 * channel switching stays available until shutdown begins.
 */
export class DesktopUpdater {
  readonly #enabled: boolean;
  readonly #log: ShutdownLog;
  readonly #listeners = new Set<(state: DesktopUpdateState) => void>();
  #state: DesktopUpdateState;
  #operation: Promise<void> | null = null;
  #checking = false;
  #proxyReplaced = false;
  #stopped = false;
  #lastCheckAt: number | null = null;
  #reservation: { owner: "local" | "remote"; done: Promise<void>; release(): void } | null = null;
  /** The zip MacUpdater's loopback server currently holds ready to hand to Squirrel. */
  #downloaded: {
    readonly channel: DesktopUpdateChannel;
    readonly version: string;
    readonly filePath: string | null;
  } | null = null;
  /** Minimum version required when retrying a failed cache-missing recovery on a channel. */
  #recoveryFloor: {
    readonly channel: DesktopUpdateChannel;
    readonly version: string;
  } | null = null;
  readonly #preference: {
    channel: DesktopUpdateChannel;
    save(channel: DesktopUpdateChannel): Promise<void>;
  };
  /** Where a restart to update says what it installs, for the next launch to check. */
  readonly #installRecordPath: string | undefined;

  constructor(options: {
    readonly updates: Pick<DesktopUpdates, "owner" | "repo" | "host"> | undefined;
    readonly installRecordPath?: string;
    readonly preference?: {
      channel: DesktopUpdateChannel;
      save(channel: DesktopUpdateChannel): Promise<void>;
    };
    readonly onFailure?: (failure: {
      readonly reason: "downgrade" | "other" | "signature";
      readonly phase: "check" | "download";
    }) => void;
    readonly log: ShutdownLog;
  }) {
    this.#log = options.log;
    this.#installRecordPath = options.installRecordPath;
    this.#preference = options.preference ?? { channel: "stable", save: async () => undefined };
    const unavailableReason = desktopUpdateUnavailableReason({
      packaged: app.isPackaged,
      platform: process.platform,
      architecture: process.arch,
      hasFeed: options.updates !== undefined,
      inApplicationsFolder: () => app.isInApplicationsFolder(),
      linuxPackage: linuxUpdatePackage,
    });
    this.#enabled = unavailableReason === null;
    this.#state = {
      status: this.#enabled ? "idle" : "unavailable",
      unavailableReason,
      channel: this.#preference.channel,
      latestVersion: null,
      currentVersion: app.getVersion(),
      availableVersion: null,
      downloadPercent: null,
      failed: null,
    };
    if (!this.#enabled || !options.updates) return;
    // The provider and cache name come from the staged app-update.yml.
    // Suppress library logs: they include URLs, local paths and staging identifiers.
    autoUpdater.logger = null;
    this.#applyChannel();
    autoUpdater.autoDownload = false;
    // Keep Squirrel.Mac unarmed until clean shutdown succeeds inside quitAndInstall(),
    // so ordinary quits never install and failed shutdowns can relaunch without racing ShipIt.
    autoUpdater.autoInstallOnAppQuit = false;
    // Every check, download and native failure passes through here exactly once.
    autoUpdater.on("error", (error: unknown) => {
      const reason = updateFailureReason(error);
      const phase =
        !this.#checking &&
        (this.#state.status === "downloading" || this.#state.status === "downloaded")
          ? "download"
          : "check";
      this.#log("desktop.update.failed", { reason });
      options.onFailure?.({ reason, phase });
    });
    autoUpdater.on("download-progress", (progress: { readonly percent: number }) => {
      if (this.#state.status !== "downloading") return;
      const percent = Math.min(100, Math.max(0, Math.floor(progress.percent)));
      if (percent !== this.#state.downloadPercent) this.#set({ downloadPercent: percent });
    });
    autoUpdater.on("update-downloaded", (info?: unknown) => {
      if (this.#state.status !== "downloading") return;
      this.#proxyReplaced = true;
      const parsed = DownloadedUpdateInfoSchema.safeParse(info);
      const reportedVersion = parsed.success ? (parsed.data.version ?? null) : null;
      const expectedVersion = this.#state.availableVersion;
      if (reportedVersion && expectedVersion && !sameVersion(reportedVersion, expectedVersion)) {
        this.#failDownload();
        return;
      }
      this.#markDownloaded(parsed.success ? (parsed.data.downloadedFile ?? null) : null);
    });
  }

  state(): DesktopUpdateState {
    return this.#state;
  }

  /** Revalidates the downloaded archive right before native Squirrel handoff. */
  async hasReadyArchive(): Promise<boolean> {
    if (this.#state.status !== "downloaded") return false;
    const retained = await this.#retainedDownloadStatus();
    return (
      retained.status === "ready" &&
      this.#state.availableVersion !== null &&
      sameVersion(retained.version, this.#state.availableVersion)
    );
  }

  subscribe(listener: (state: DesktopUpdateState) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  /** Background checks omit `checking`, and a failed one keeps the last state. */
  start(signal: AbortSignal): void {
    if (!this.#enabled || signal.aborted) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let waiting: Promise<void> | null = null;
    let wakePending = false;
    let wakeNotBefore = 0;
    const untilStale = (maxAgeMs: number) => {
      if (this.#lastCheckAt === null) return 0;
      const now = Date.now();
      if (this.#lastCheckAt > now) this.#lastCheckAt = now;
      return maxAgeMs - (now - this.#lastCheckAt);
    };
    const schedule = (delay: number) => {
      clearTimeout(timer);
      timer = setTimeout(tick, delay);
    };
    const tick = () => {
      if (signal.aborted) return;
      const maxAgeMs = wakePending ? desktopUpdateResumeCooldownMs : desktopUpdateCheckIntervalMs;
      const remaining = untilStale(maxAgeMs);
      if (remaining > 0) {
        wakePending = false;
        wakeNotBefore = 0;
        schedule(untilStale(desktopUpdateCheckIntervalMs));
        return;
      }
      if (wakePending) {
        const now = Date.now();
        if (wakeNotBefore - now > desktopUpdateResumeDelayMs)
          wakeNotBefore = now + desktopUpdateResumeDelayMs;
        const wakeRemaining = wakeNotBefore - now;
        if (wakeRemaining > 0) {
          schedule(wakeRemaining);
          return;
        }
      }
      const busy = this.#reservation?.done ?? this.#operation;
      if (busy) {
        clearTimeout(timer);
        if (waiting === busy) return;
        waiting = busy;
        void busy.then(() => {
          if (signal.aborted || waiting !== busy) return;
          waiting = null;
          // A manual check waiting on the same reservation may satisfy this one,
          // and a wake recovery delay still applies if resume fired while busy.
          schedule(0);
        });
        return;
      }
      wakePending = false;
      wakeNotBefore = 0;
      schedule(desktopUpdateCheckIntervalMs);
      if (this.#checkable()) void this.#check(false);
    };
    schedule(desktopUpdateFirstCheckMs);
    void this.#checkLastInstall(signal);
    const resume = () => {
      if (this.#stopped || untilStale(desktopUpdateResumeCooldownMs) > 0) return;
      wakePending = true;
      wakeNotBefore = Date.now() + desktopUpdateResumeDelayMs;
      // Wait briefly for network recovery after wake unless already waiting on a busy action.
      if (!waiting) schedule(desktopUpdateResumeDelayMs);
    };
    powerMonitor.on("resume", resume);
    signal.addEventListener(
      "abort",
      () => {
        this.#stopped = true;
        clearTimeout(timer);
        powerMonitor.off("resume", resume);
      },
      { once: true },
    );
  }

  /**
   * Records the update the installer is taking over, right before the handoff,
   * so the next launch can tell whether it installed.
   */
  async recordInstallStart(): Promise<void> {
    const record = this.#installRecord();
    if (!this.#installRecordPath || !record) return;
    await recordUpdateInstall(this.#installRecordPath, record).catch(() =>
      this.#log("desktop.update.install-record-failed", {}),
    );
  }

  /** The update did not install and the old version is about to relaunch: say so at once. */
  recordInstallFailed(): void {
    const record = this.#installRecord();
    if (this.#installRecordPath && record)
      recordUpdateInstallFailed(this.#installRecordPath, record);
  }

  #installRecord() {
    const targetVersion = this.#downloaded?.version ?? this.#state.availableVersion;
    return targetVersion
      ? { fromVersion: this.#state.currentVersion, targetVersion, startedAt: Date.now() }
      : null;
  }

  /** Whether the last restart to update left this launch on the old version. */
  async #checkLastInstall(signal: AbortSignal): Promise<void> {
    const recordPath = this.#installRecordPath;
    if (!recordPath) return;
    const last = await readNotAppliedUpdate(recordPath, this.#state.currentVersion);
    if (!last || signal.aborted) return;
    if (last.pendingMs > 0) {
      // The installer usually ends this process before then.
      const timer = setTimeout(() => void this.#checkLastInstall(signal), last.pendingMs);
      timer.unref?.();
      signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
      return;
    }
    this.#log("desktop.update.not-applied", {});
    this.#set({ notAppliedVersion: last.version });
  }

  /** The person's check: always a fresh one, after any background check finishes. */
  async #requestedCheck(): Promise<DesktopUpdateState> {
    while (this.#operation) await this.#operation;
    if (this.#enabled && this.#checkable()) await this.#check(true);
    return this.#state;
  }

  async #queryFeed(): Promise<Awaited<ReturnType<typeof autoUpdater.checkForUpdates>>> {
    this.#lastCheckAt = Date.now();
    this.#log("desktop.update.checking", {});
    this.#applyChannel();
    this.#checking = true;
    try {
      return await autoUpdater.checkForUpdates();
    } finally {
      this.#checking = false;
    }
  }

  #recordRecoveryFloor(version: string): void {
    const channel = this.#state.channel;
    if (
      !this.#recoveryFloor ||
      this.#recoveryFloor.channel !== channel ||
      supersedesVersion(version, this.#recoveryFloor.version)
    ) {
      this.#recoveryFloor = { channel, version };
    }
  }

  async #retainedDownloadStatus(): Promise<
    | { readonly status: "none" }
    | { readonly status: "missing"; readonly version: string }
    | { readonly status: "ready"; readonly version: string }
  > {
    if (!this.#downloaded || this.#downloaded.channel !== this.#state.channel)
      return { status: "none" };
    const { version, filePath } = this.#downloaded;
    if (filePath) {
      const exists = await access(filePath).then(
        () => true,
        () => false,
      );
      if (!exists) {
        this.#downloaded = null;
        this.#recordRecoveryFloor(version);
        return { status: "missing", version };
      }
    }
    return { status: "ready", version };
  }

  async #retainedDownloadForChannel(): Promise<string | null> {
    const retained = await this.#retainedDownloadStatus();
    return retained.status === "ready" ? retained.version : null;
  }

  #effectiveRecoveryFloor(explicit?: string): string | null {
    const channelFloor =
      this.#recoveryFloor?.channel === this.#state.channel ? this.#recoveryFloor.version : null;
    if (!explicit) return channelFloor;
    if (!channelFloor) return explicit;
    return supersedesVersion(channelFloor, explicit) ? channelFloor : explicit;
  }

  async #refreshBeforeDownload(options: {
    readonly minimumVersion?: string;
  }): Promise<"already-downloaded" | "download" | "none"> {
    try {
      const result = await this.#queryFeed();
      const latestVersion = result?.updateInfo.version ?? null;
      if (result?.isUpdateAvailable) {
        const downloadedForChannel = await this.#retainedDownloadForChannel();
        if (
          downloadedForChannel &&
          (!latestVersion || !supersedesVersion(latestVersion, downloadedForChannel))
        ) {
          this.#set({
            status: "downloaded",
            availableVersion: downloadedForChannel,
            latestVersion: downloadedForChannel,
            downloadPercent: null,
            failed: null,
          });
          return "already-downloaded";
        }
        const minimumVersion = this.#effectiveRecoveryFloor(options.minimumVersion);
        if (
          minimumVersion &&
          (!latestVersion || !meetsMinimumVersion(latestVersion, minimumVersion))
        ) {
          this.#set({
            status: "error",
            availableVersion: minimumVersion,
            latestVersion: minimumVersion,
            downloadPercent: null,
            failed: "download",
          });
          return "none";
        }
        this.#log("desktop.update.available", {});
        this.#set({
          availableVersion: latestVersion,
          latestVersion,
          failed: null,
        });
        return "download";
      }
      this.#recoveryFloor = null;
      this.#log("desktop.update.not-available", {});
      this.#set({
        // With downgrades disabled, an unavailable unequal version is older.
        status:
          latestVersion && latestVersion !== this.#state.currentVersion ? "ahead" : "up-to-date",
        availableVersion: null,
        latestVersion,
        downloadPercent: null,
        failed: null,
      });
      return "none";
    } catch {
      // Cache recovery must never fall back to an older offer cached inside electron-updater.
      const minimumVersion = this.#effectiveRecoveryFloor(options.minimumVersion);
      if (minimumVersion) {
        this.#failDownload();
        return "none";
      }
      // A failed refresh keeps electron-updater's previously cached offer so Download still works.
      return "download";
    }
  }

  async #backupArchive(filePath: string): Promise<string | null> {
    const pendingDir = path.dirname(filePath);
    const backupPath = path.join(
      path.dirname(pendingDir),
      `.opensteer-retained-${process.pid}-${crypto.randomUUID()}${path.extname(filePath)}`,
    );
    try {
      await link(filePath, backupPath);
      return backupPath;
    } catch {
      try {
        await copyFile(filePath, backupPath);
        return backupPath;
      } catch {
        return null;
      }
    }
  }

  async #restoreArchive(backupPath: string | null, filePath: string | null): Promise<boolean> {
    if (!filePath) return true;
    if (backupPath) {
      try {
        await mkdir(path.dirname(filePath), { recursive: true });
        await rename(backupPath, filePath);
        return true;
      } catch {
        return false;
      }
    }
    return access(filePath).then(
      () => true,
      () => false,
    );
  }

  async #transferUpdate(options?: { readonly restoreOnFailure?: boolean }): Promise<void> {
    const previous = this.#downloaded;
    const backupPath = previous?.filePath ? await this.#backupArchive(previous.filePath) : null;
    this.#downloaded = null;
    this.#proxyReplaced = false;
    this.#log("desktop.update.downloading", {});
    let replaced = false;
    try {
      const files = await autoUpdater.downloadUpdate();
      if (this.#state.status === "downloading") {
        const filePath =
          Array.isArray(files) && typeof files[0] === "string" && files[0].length > 0
            ? files[0]
            : null;
        this.#markDownloaded(filePath);
      }
      replaced = this.#state.status === "downloaded";
    } catch {
      replaced = false;
    } finally {
      if (replaced) {
        if (backupPath) await rm(backupPath, { force: true }).catch(() => undefined);
      } else {
        // Only restore the prior archive when MacUpdater never replaced its loopback server.
        const canRestore = previous !== null && !this.#proxyReplaced;
        const restored = canRestore
          ? await this.#restoreArchive(backupPath, previous.filePath)
          : false;
        if (backupPath) await rm(backupPath, { force: true }).catch(() => undefined);
        if (canRestore && restored) {
          this.#downloaded = previous;
          if (options?.restoreOnFailure && previous.channel === this.#state.channel) {
            this.#set({
              status: "downloaded",
              availableVersion: previous.version,
              latestVersion: this.#state.latestVersion ?? previous.version,
              downloadPercent: null,
              failed: null,
            });
          } else if (this.#state.status === "downloading") {
            this.#failDownload();
          }
        } else if (this.#state.status === "downloading") {
          this.#failDownload();
        }
      }
    }
  }

  /** Downloads the version on offer, optionally refreshing first, or retries its failed download. */
  async #download(options: {
    readonly refresh: boolean;
    readonly expectedVersion?: string;
    readonly minimumVersion?: string;
    readonly restoreOnFailure?: boolean;
  }): Promise<void> {
    // A check in flight may replace the offer.
    while (this.#operation) await this.#operation;
    if (options.expectedVersion && this.#state.availableVersion !== options.expectedVersion)
      throw new Error("The desktop update offer changed.");
    const { status, failed } = this.#state;
    if (this.#stopped || !(status === "available" || (status === "error" && failed === "download")))
      return;
    await this.#exclusive(async () => {
      this.#set({ status: "downloading", downloadPercent: 0, failed: null });
      if (options.refresh) {
        // electron-updater downloads what its last check cached, which may be stale.
        const outcome = await this.#refreshBeforeDownload(
          options.minimumVersion ? { minimumVersion: options.minimumVersion } : {},
        );
        if (outcome !== "download" || this.#stopped) return;
      }
      await this.#transferUpdate(options.restoreOnFailure ? { restoreOnFailure: true } : undefined);
    });
  }

  /** Wait out an active check before changing the provider or its saved offer. */
  async #setChannel(value: DesktopUpdateChannel): Promise<DesktopUpdateState> {
    const channel = DesktopUpdateChannelSchema.parse(value);
    const assertSwitchable = () => {
      if (this.#state.status === "downloading")
        throw new Error("Wait for the current download to finish before changing update channel.");
      if (this.#stopped) throw new Error("The app is shutting down.");
    };
    assertSwitchable();
    while (this.#operation) await this.#operation;
    assertSwitchable();
    await this.#exclusive(async () => {
      this.#set({
        status: this.#enabled ? "checking" : "unavailable",
        availableVersion: null,
        latestVersion: null,
        downloadPercent: null,
        failed: null,
      });
      try {
        await this.#preference.save(channel);
      } catch {
        this.#set({ status: this.#enabled ? "error" : "unavailable", failed: "check" });
        throw new Error("Couldn't save update channel.");
      }
      if (this.#recoveryFloor?.channel !== channel) this.#recoveryFloor = null;
      this.#set({ channel });
      if (this.#enabled) await this.#performCheck(true);
    });
    return this.#state;
  }

  check(): Promise<DesktopUpdateState> {
    return this.#reserve("local", () => this.#requestedCheck());
  }

  setChannel(channel: DesktopUpdateChannel): Promise<DesktopUpdateState> {
    if (this.#state.status === "downloading")
      return Promise.reject(
        new Error("Wait for the current download to finish before changing update channel."),
      );
    return this.#reserve("local", () => this.#setChannel(channel));
  }

  async #downloadWithFloor(refresh: boolean): Promise<void> {
    const minimumVersion =
      this.#recoveryFloor?.channel === this.#state.channel
        ? this.#recoveryFloor.version
        : undefined;
    await this.#download(minimumVersion ? { refresh, minimumVersion } : { refresh });
  }

  async download(): Promise<void> {
    await this.#reserve("local", async () => {
      if (!this.#state.availableVersion) return;
      await this.#downloadWithFloor(true);
    });
  }

  restart(install: () => Promise<void>): Promise<void> {
    return this.#reserve("local", () => this.#restart(install, { refresh: true }));
  }

  /**
   * Drives local updates to the requested target state:
   * - `"check"`: refreshes the feed without starting a download.
   * - `"stage"`: checks if needed and downloads an available update, stopping before restart.
   * - `"install"`: checks if needed, downloads an available update, and restarts to install it.
   */
  update(mode: DesktopUpdateMode, install: () => Promise<void>): Promise<DesktopUpdateState> {
    return this.#reserve("local", async () => {
      if (!this.#enabled) return this.#state;
      if (this.#stopped) {
        if (mode === "install") throw new Error("The desktop update is no longer ready.");
        return this.#state;
      }
      if (mode === "check") return this.#requestedCheck();
      while (this.#operation) await this.#operation;
      if (this.#stopped) {
        if (mode === "install") throw new Error("The desktop update is no longer ready.");
        return this.#state;
      }
      if (mode === "install" && this.#state.status === "downloaded") {
        await this.#restart(install, { refresh: true });
        return this.#state;
      }
      if (this.#state.status === "downloaded") {
        const retained = await this.#retainedDownloadStatus();
        if (retained.status === "ready") return this.#state;
        const minimumVersion =
          retained.status === "missing" ? retained.version : this.#state.availableVersion;
        if (minimumVersion) {
          this.#recordRecoveryFloor(minimumVersion);
          this.#set({ status: "available", downloadPercent: null, failed: null });
          await this.#download({ refresh: true, minimumVersion });
        }
        return this.#state;
      }
      const hadOffer =
        this.#state.status === "available" ||
        (this.#state.status === "error" && this.#state.failed === "download");
      if (!hadOffer) {
        await this.#requestedCheck();
      }
      const afterCheck = this.state();
      if (
        !this.#stopped &&
        (afterCheck.status === "available" ||
          (afterCheck.status === "error" && afterCheck.failed === "download"))
      ) {
        await this.#downloadWithFloor(hadOffer);
      }
      if (mode === "install" && !this.#stopped && this.state().status === "downloaded") {
        await this.#restart(install, { refresh: false });
      }
      return this.state();
    });
  }

  remoteAction<T>(run: (action: DesktopUpdateAction) => Promise<T>): Promise<T> {
    return this.#reserve("remote", () => {
      let targetVersion: string | null = null;
      return run({
        check: () => this.#requestedCheck(),
        setChannel: (channel) => this.#setChannel(channel),
        download: async (target) => {
          while (this.#operation) await this.#operation;
          if (this.#state.availableVersion !== target)
            throw new Error("The desktop update offer changed.");
          if (this.#state.status === "downloaded") {
            const retained = await this.#retainedDownloadStatus();
            if (retained.status === "ready" && sameVersion(retained.version, target)) {
              targetVersion = target;
              return;
            }
            throw new Error("The desktop update could not be downloaded.");
          }
          await this.#download({ refresh: false, expectedVersion: target });
          const current = this.state();
          if (
            current.status !== "downloaded" ||
            current.availableVersion !== target ||
            !this.#downloaded ||
            !sameVersion(this.#downloaded.version, target)
          )
            throw new Error("The desktop update could not be downloaded.");
          targetVersion = target;
        },
        restart: (install) =>
          this.#restart(install, {
            refresh: false,
            ...(targetVersion ? { expectedVersion: targetVersion } : {}),
          }),
      });
    });
  }

  async #restart(
    install: () => Promise<void>,
    options: { readonly refresh: boolean; readonly expectedVersion?: string },
  ): Promise<void> {
    const priorStaged =
      options.refresh && this.#state.status === "downloaded" && this.#state.availableVersion
        ? { channel: this.#state.channel, version: this.#state.availableVersion }
        : null;
    while (this.#operation) await this.#operation;
    if (this.#stopped) throw new Error("The desktop update is no longer ready.");
    if (
      priorStaged &&
      this.#state.status === "available" &&
      this.#state.channel === priorStaged.channel &&
      this.#state.availableVersion &&
      supersedesVersion(this.#state.availableVersion, priorStaged.version)
    ) {
      // An in-flight poll superseded our staged build right as Restart was clicked.
      await this.#download({ refresh: false, restoreOnFailure: true });
    } else if (this.#state.status !== "downloaded") {
      throw new Error("The desktop update is no longer ready.");
    } else if (options.refresh) {
      const retained = await this.#retainedDownloadStatus();
      if (retained.status !== "ready") {
        // A cache cleaner deleted the downloaded zip; only recover the same or a newer version.
        const minimumVersion =
          retained.status === "missing" ? retained.version : this.#state.availableVersion;
        if (!minimumVersion) throw new Error("The desktop update is no longer ready.");
        this.#recordRecoveryFloor(minimumVersion);
        this.#set({ status: "available", downloadPercent: null, failed: null });
        await this.#download({ refresh: true, minimumVersion });
        if (
          this.#state.status !== "downloaded" ||
          !this.#downloaded ||
          !meetsMinimumVersion(this.#downloaded.version, minimumVersion)
        )
          throw new Error("The desktop update is no longer ready.");
      } else {
        await this.#exclusive(async () => {
          let latestVersion: string | null = null;
          try {
            const result = await this.#queryFeed();
            const candidate = result?.updateInfo.version ?? null;
            if (
              result?.isUpdateAvailable &&
              candidate &&
              supersedesVersion(candidate, retained.version)
            ) {
              latestVersion = candidate;
            }
          } catch {
            // Keep the already-downloaded update ready when offline or the feed errors.
          }
          if (!latestVersion || this.#stopped) return;
          this.#log("desktop.update.available", {});
          this.#set({
            status: "downloading",
            availableVersion: latestVersion,
            latestVersion,
            downloadPercent: 0,
            failed: null,
          });
          await this.#transferUpdate({ restoreOnFailure: true });
        });
      }
    }
    if (
      this.#stopped ||
      this.#state.status !== "downloaded" ||
      (options.expectedVersion &&
        (!this.#downloaded || !sameVersion(this.#downloaded.version, options.expectedVersion)))
    )
      throw new Error("The desktop update is no longer ready.");
    const verifiedArchive = await this.#retainedDownloadStatus();
    if (verifiedArchive.status !== "ready") {
      if (options.refresh && verifiedArchive.status === "missing") {
        this.#failDownload();
      }
      throw new Error("The desktop update is no longer ready.");
    }
    await install();
  }

  #reservedRemotely(): boolean {
    return this.#reservation?.owner === "remote";
  }

  async #reserve<T>(owner: "local" | "remote", run: () => Promise<T>): Promise<T> {
    if (this.#reservedRemotely()) throw new Error("A remote desktop update is in progress.");
    while (this.#reservation) {
      if (owner === "remote") throw new Error("A local desktop update action is in progress.");
      await this.#reservation.done;
      if (this.#reservedRemotely()) throw new Error("A remote desktop update is in progress.");
    }
    let release!: () => void;
    const reservation = {
      owner,
      done: new Promise<void>((resolve) => {
        release = resolve;
      }),
      release: () => release(),
    };
    this.#reservation = reservation;
    // Local checks retain their existing progress notifications.
    if (owner === "remote") this.#set({ reservedBy: owner });
    try {
      return await run();
    } finally {
      if (this.#reservation === reservation) {
        this.#reservation = null;
        if (owner === "remote") this.#set({ reservedBy: null });
        reservation.release();
      }
    }
  }

  #applyChannel(): void {
    autoUpdater.channel = this.#state.channel === "stable" ? "latest" : "insider";
    autoUpdater.allowPrerelease = this.#state.channel === "beta";
    // The channel setter enables downgrades; this must come last.
    autoUpdater.allowDowngrade = false;
  }

  #checkable(): boolean {
    return !this.#stopped && this.#state.status !== "downloading";
  }

  async #check(manual: boolean): Promise<void> {
    await this.#exclusive(() => this.#performCheck(manual));
  }

  async #performCheck(manual: boolean): Promise<void> {
    if (manual)
      this.#set({ status: "checking", availableVersion: null, latestVersion: null, failed: null });
    try {
      const result = await this.#queryFeed();
      const latestVersion = result?.updateInfo.version ?? null;
      if (result?.isUpdateAvailable) {
        const downloadedForChannel = await this.#retainedDownloadForChannel();
        const recoveryFloor =
          this.#recoveryFloor?.channel === this.#state.channel ? this.#recoveryFloor.version : null;
        if (
          downloadedForChannel &&
          (!latestVersion || !supersedesVersion(latestVersion, downloadedForChannel))
        ) {
          this.#set({
            status: "downloaded",
            availableVersion: downloadedForChannel,
            latestVersion: downloadedForChannel,
            failed: null,
          });
        } else if (
          recoveryFloor &&
          (!latestVersion || !meetsMinimumVersion(latestVersion, recoveryFloor))
        ) {
          this.#set({
            status: "error",
            availableVersion: recoveryFloor,
            latestVersion: recoveryFloor,
            downloadPercent: null,
            failed: "download",
          });
        } else {
          this.#log("desktop.update.available", {});
          this.#set({
            status: "available",
            availableVersion: latestVersion,
            latestVersion,
            failed: null,
          });
        }
      } else {
        this.#recoveryFloor = null;
        this.#log("desktop.update.not-available", {});
        this.#set({
          // With downgrades disabled, an unavailable unequal version is older.
          status:
            latestVersion && latestVersion !== this.#state.currentVersion ? "ahead" : "up-to-date",
          availableVersion: null,
          latestVersion,
          failed: null,
        });
      }
    } catch {
      if (manual) {
        const downloadedForChannel = await this.#retainedDownloadForChannel();
        // Keep an already-downloaded update ready on the same channel if a check fails offline.
        if (downloadedForChannel) {
          this.#set({
            status: "downloaded",
            availableVersion: downloadedForChannel,
            latestVersion: downloadedForChannel,
            failed: null,
          });
        } else {
          // A background failure keeps what the person last saw.
          this.#set({
            status: "error",
            availableVersion: null,
            latestVersion: null,
            failed: "check",
          });
        }
      }
    }
  }

  #markDownloaded(filePath: string | null = null): void {
    const version = this.#state.availableVersion;
    if (version) this.#downloaded = { channel: this.#state.channel, version, filePath };
    this.#recoveryFloor = null;
    this.#log("desktop.update.downloaded", {});
    this.#set({ status: "downloaded", downloadPercent: null, failed: null });
  }

  async #exclusive(run: () => Promise<void>): Promise<void> {
    let release!: () => void;
    // Reserve before publishing state: a subscriber may request another action.
    this.#operation = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      await run();
    } finally {
      this.#operation = null;
      release();
    }
  }

  #failDownload(): void {
    this.#set({ status: "error", downloadPercent: null, failed: "download" });
  }

  #set(change: Partial<DesktopUpdateState>): void {
    this.#state = { ...this.#state, ...change };
    for (const listener of this.#listeners) listener(this.#state);
  }
}
