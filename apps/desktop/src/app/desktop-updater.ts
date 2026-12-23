import { execFile, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { access, copyFile, link, mkdir, rename, rm } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { app, autoUpdater as nativeUpdater, powerMonitor } from "electron";
import { AppImageUpdater, DebUpdater, autoUpdater } from "electron-updater";
import {
  DesktopUpdateChannelSchema,
  resolveDesktopAppBranding,
  type DesktopUpdateChannel,
  type DesktopUpdateFollows,
  type DesktopUpdateMode,
  type DesktopUpdateState,
  type DesktopUpdateUnavailableReason,
} from "@opensteer/protocol/desktop";
import type { DesktopUpdates } from "../config.js";
import type { DesktopUpdateHandoffControls, ShutdownLog } from "./desktop-shutdown.js";
import {
  forgetUpdateInstall,
  readNotAppliedUpdate,
  recordUpdateInstall,
  recordUpdateInstallFailed,
  updateInstallGraceMs,
} from "./update-install-record.js";
import type { MacUpdateInstall } from "./mac-update-install.js";
import { updateFeedFetch } from "./electron-update-network.js";
import { installUpdateTransfer } from "./electron-update-transfer.js";
import { resolvePlatformInsiderVersion, type ResolvedInsiderRelease } from "./insider-release.js";
import { z } from "zod";

/**
 * Hands a downloaded update to its installer after clean desktop shutdown. On a Mac the update is
 * prepared by then (`DesktopUpdater.prepareInstall`): ShipIt waits for this process to exit, and
 * Squirrel's own quit has it reopen the app. Windows and Linux install from the downloaded
 * installer or package instead: see `handOffInstallerUpdate`.
 */
export async function handOffDesktopUpdate(options: {
  readonly isReady: () => boolean;
  readonly verifyArchive?: () => Promise<boolean>;
  readonly destroyWindows: () => void;
  readonly controls: DesktopUpdateHandoffControls;
}): Promise<void> {
  if (process.platform === "darwin") {
    options.destroyWindows();
    return new Promise<void>((_resolve, reject) => {
      nativeUpdater.once("error", (error: unknown) =>
        reject(error instanceof Error ? error : new Error("Native update handoff failed.")),
      );
      autoUpdater.quitAndInstall();
    });
  }
  if (!options.isReady()) throw new Error("The desktop update is no longer ready.");
  if (options.verifyArchive && !(await options.verifyArchive()))
    throw new Error("The desktop update archive is no longer available.");
  return handOffInstallerUpdate(options);
}

/**
 * The account's main computer, as a computer that follows it last read it. A follower keeps its
 * channel and installs only its exact release, so it never runs ahead of it.
 */
export interface DesktopUpdateLeader {
  readonly name: string;
  /**
   * The version it runs; null until a follower first reads it, when this copy waits rather than
   * update on its own and risk running ahead of it.
   */
  readonly version: string | null;
  /** Its update channel, which a follower keeps as its own; null until read. */
  readonly channel: DesktopUpdateChannel | null;
  /** Whether the last read reached it; one out of reach keeps its last known version. */
  readonly reachable: boolean;
}

/** A published Desktop release version: `X.Y.Z` on Stable, `X.Y.Z-insider` on Beta. */
const DesktopReleaseVersionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-insider)?$/u;

/**
 * The download folder of one exact Desktop release, tagged as `scripts/desktop-public-release.ts`
 * tags it: Stable `desktop-v<version>`, Beta `v<version>` (a Beta version ends in `-insider`).
 * Its update metadata (`latest-mac.yml`, `insider-mac.yml`, …) offers that release alone.
 */
export function desktopReleaseFeedUrl(
  updates: Pick<DesktopUpdates, "owner" | "repo" | "host">,
  version: string,
): string | null {
  if (!DesktopReleaseVersionPattern.test(version)) return null;
  const tag = version.endsWith("-insider") ? `v${version}` : `desktop-v${version}`;
  return `https://${updates.host ?? "github.com"}/${updates.owner}/${updates.repo}/releases/download/${tag}/`;
}

/**
 * This copy against the version a follower matches. Stable and Beta of the same release
 * (`0.1.9` and `0.1.9-insider`) are one release line, so the Stable copy is not ahead.
 */
export function desktopFollowRelation(
  current: string,
  leader: string,
): DesktopUpdateFollows["relation"] {
  const compared = compareSemver(current, leader);
  if (compared === null) return "unknown";
  if (compared < 0) return "behind";
  if (compared === 0) return "matched";
  const core = (version: string) => version.trim().replace(/^v/u, "").split(/[-+]/u)[0];
  return core(current) === core(leader) ? "matched" : "ahead";
}

/** What offers and downloads belong to: the channel's feed, one pinned release, or none yet. */
function desktopFeedKey(feed: {
  readonly pin: string | null;
  readonly pending: boolean;
  readonly channel: DesktopUpdateChannel;
}): string {
  if (feed.pending) return "pending";
  return feed.pin ? `release:${feed.pin}` : feed.channel;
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
/** How soon a follower tries its main computer's release again after a download failed. */
export const desktopFollowRetryMs = 5 * 60_000;

const NativeUpdateErrorSchema = z.object({
  domain: z.string().optional(),
  message: z.string().optional(),
});

const UpdateFailureDetailSchema = z.object({
  code: z.string().optional().catch(undefined),
  statusCode: z.number().int().optional().catch(undefined),
  message: z.string().optional().catch(undefined),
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

/**
 * The failure's code for the log, when it carries one that names no URL or path: electron-updater's
 * or Node's own (`ERR_UPDATER_CHANNEL_FILE_NOT_FOUND`), Chromium's network error
 * (`net::ERR_BLOCKED_BY_CLIENT`), an HTTP status (`http-404`), or the Beta resolver's timeout.
 */
export function updateFailureCode(error: unknown): string | null {
  const parsed = UpdateFailureDetailSchema.safeParse(error);
  if (!parsed.success) return null;
  const { code, statusCode, message = "" } = parsed.data;
  if (code && /^ERR_[A-Z0-9_]+$/u.test(code)) return code;
  const network = /\bnet::ERR_[A-Z0-9_]+/u.exec(message)?.[0];
  if (network) return network;
  if (statusCode !== undefined) return `http-${statusCode}`;
  const status = /\(HTTP (\d{3})\)/u.exec(message)?.[1];
  if (status) return `http-${status}`;
  if (message.startsWith("Timed out resolving Insider release")) return "timeout";
  return null;
}

/** What `desktop.update.failed` records: a fixed cause, and the failure's code when it has one. */
function updateFailureFields(error: unknown): {
  readonly reason: "downgrade" | "other" | "signature";
  readonly code?: string;
} {
  const code = updateFailureCode(error);
  return { reason: updateFailureReason(error), ...(code === null ? {} : { code }) };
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
 * Downloads stay local until an explicit restart to update, so plain quits never
 * install, newer releases can supersede a stale download, and channel switching
 * stays available until that restart is under way.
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
  /**
   * The zip MacUpdater's loopback server currently holds ready to hand to Squirrel, from the feed
   * (`#feedKey`) that offered it.
   */
  #downloaded: {
    readonly feed: string;
    readonly version: string;
    readonly filePath: string | null;
  } | null = null;
  /** Minimum version required when retrying a failed cache-missing recovery on a feed. */
  #recoveryFloor: {
    readonly feed: string;
    readonly version: string;
  } | null = null;
  /**
   * The offer electron-updater holds for `downloadUpdate()`, and the feed it came from: the
   * library keeps an offer across checks that find nothing, so a download proves its source.
   */
  #offer: { readonly feed: string; readonly version: string } | null = null;
  /** The account's main computer this copy follows, as last read; null while it is independent. */
  #leader: DesktopUpdateLeader | null = null;
  /** The release the feed is pinned to while following; null on the channel's own feed. */
  #pin: string | null = null;
  /** Following a main computer whose version is not known yet: no feed, no downloads. */
  #pending = false;
  /** A restart to this version started moments ago and may still be installing. */
  #installPending: string | null = null;
  #installRecordRead: Promise<void> = Promise.resolve();
  /** The generic feed URL electron-updater's provider points at; null for the staged GitHub config. */
  #providerFeedUrl: string | null = null;
  readonly #onFailure:
    | ((failure: {
        readonly reason: "downgrade" | "other" | "signature";
        readonly phase: "check" | "download";
      }) => void)
    | undefined;
  readonly #resolveInsiderVersion: (options: {
    readonly updates: Pick<DesktopUpdates, "owner" | "repo" | "host">;
    readonly currentVersion: string;
  }) => Promise<ResolvedInsiderRelease>;
  #following: Promise<void> | null = null;
  #followAgain = false;
  /** After a download of the followed release fails, reads of an unchanged one retry after this. */
  #followRetryAt = 0;
  readonly #updates: Pick<DesktopUpdates, "owner" | "repo" | "host"> | undefined;
  readonly #preference: {
    channel: DesktopUpdateChannel;
    save(channel: DesktopUpdateChannel): Promise<void>;
  };
  /** Where a restart to update says what it installs, for the next launch to check. */
  readonly #installRecordPath: string | undefined;
  readonly #macInstall: Pick<MacUpdateInstall, "cancel" | "prepare"> | undefined;

  constructor(options: {
    readonly updates: Pick<DesktopUpdates, "owner" | "repo" | "host"> | undefined;
    readonly installRecordPath?: string;
    /** Set on a Mac, whose installer prepares an update before the app closes. */
    readonly macInstall?: Pick<MacUpdateInstall, "cancel" | "prepare"> | undefined;
    readonly preference?: {
      channel: DesktopUpdateChannel;
      save(channel: DesktopUpdateChannel): Promise<void>;
    };
    /**
     * The main computer this copy followed when it last ran, as last read. Starting from it, the
     * first check after a restart reads only that release, or nothing while its version is unknown.
     */
    readonly following?: Omit<DesktopUpdateLeader, "reachable"> | null;
    readonly onFailure?: (failure: {
      readonly reason: "downgrade" | "other" | "signature";
      readonly phase: "check" | "download";
    }) => void;
    readonly resolveInsiderVersion?: (options: {
      readonly updates: Pick<DesktopUpdates, "owner" | "repo" | "host">;
      readonly currentVersion: string;
    }) => Promise<ResolvedInsiderRelease>;
    readonly log: ShutdownLog;
  }) {
    this.#log = options.log;
    this.#updates = options.updates;
    this.#onFailure = options.onFailure;
    this.#resolveInsiderVersion =
      options.resolveInsiderVersion ??
      (({ updates, currentVersion }) =>
        resolvePlatformInsiderVersion({
          updates,
          currentVersion,
          compareSemver,
          // electron-updater's own transport: the default session is the window's, and refuses it.
          fetchImpl: updateFeedFetch,
        }));
    this.#installRecordPath = options.installRecordPath;
    this.#macInstall = options.macInstall;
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
    if (options.following) {
      const { name, version, channel } = options.following;
      this.#leader = { name, version, channel, reachable: false };
      const desired = this.#desiredFollow();
      this.#pin = desired.pin;
      this.#pending = desired.pending;
      this.#state = {
        ...this.#state,
        channel: desired.channel,
        follows: this.#followsFor(this.#leader),
      };
    }
    if (!this.#enabled || !options.updates) return;
    // The provider and cache name come from the staged app-update.yml.
    // Suppress library logs: they include URLs, local paths and staging identifiers.
    autoUpdater.logger = null;
    installUpdateTransfer(autoUpdater, { log: options.log });
    this.#applyFeed();
    autoUpdater.autoDownload = false;
    // Keep Squirrel.Mac unarmed until a restart is asked for (`prepareInstall`), so ordinary
    // quits never install.
    autoUpdater.autoInstallOnAppQuit = false;
    // Every check, download and native failure passes through here exactly once.
    autoUpdater.on("error", (error: unknown) => {
      const failure = updateFailureFields(error);
      const { reason } = failure;
      const phase =
        !this.#checking &&
        (this.#state.status === "downloading" || this.#state.status === "downloaded")
          ? "download"
          : "check";
      this.#log("desktop.update.failed", failure);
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

  /** Revalidates the downloaded archive right before an installer takes it. */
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
      // A follower reads only its main computer's release, and only while it is behind it.
      if (!this.#settled() || (this.#pin && this.#state.follows?.relation === "behind"))
        this.#reconcileFollow();
      else if (!this.#pin && !this.#pending && this.#checkable()) void this.#check(false);
    };
    schedule(desktopUpdateFirstCheckMs);
    this.#installRecordRead = this.#checkLastInstall(signal).catch(() => undefined);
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
   * Everything about an install that can be slow or fail while the app is still open: on a Mac
   * the archive is unpacked and verified, and its installer waits for this app to exit. A failure
   * leaves the app as it was. `cancelInstall` takes a prepared install back.
   */
  async prepareInstall(): Promise<void> {
    if (!(await this.hasReadyArchive()))
      throw new Error("The desktop update archive is no longer available.");
    if (process.platform !== "darwin") return;
    const record = this.#installRecord();
    if (!this.#macInstall || !this.#installRecordPath || !record)
      throw new Error("This copy of the app cannot be updated in place.");
    this.#set({ preparing: true });
    try {
      // First, and only if it can be written: from here on an exit of any kind may install, and
      // an old copy opened meanwhile knows it from this record alone (`yieldToMacInstall`).
      await recordUpdateInstall(this.#installRecordPath, record);
      await this.#macInstall.prepare();
    } catch (error) {
      this.#log("desktop.update.prepare-failed", {});
      // The same archive fails again: only the person's own click tries it again.
      this.#set({ notAppliedVersion: record.targetVersion });
      this.cancelInstall();
      throw error;
    }
  }

  /** The restart was called off: quitting installs nothing again. Synchronous, for an exit. */
  cancelInstall(): void {
    if (!this.#macInstall) return;
    this.#macInstall.cancel();
    if (this.#installRecordPath) forgetUpdateInstall(this.#installRecordPath);
    if (!this.#stopped) this.#set({ preparing: false });
  }

  /** Whether the staged release is still the one to install: the main computer may have moved. */
  installStillWanted(): boolean {
    return this.#state.status === "downloaded" && this.#settled();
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
    const last = await readNotAppliedUpdate(
      recordPath,
      this.#state.currentVersion,
      Date.now(),
      this.#macInstall ? 0 : updateInstallGraceMs,
    );
    if (!last || signal.aborted) return;
    if (last.pendingMs > 0) {
      this.#installPending = last.version;
      // The installer usually ends this process before then.
      const timer = setTimeout(() => void this.#checkLastInstall(signal), last.pendingMs);
      timer.unref?.();
      signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
      return;
    }
    this.#installPending = null;
    this.#log("desktop.update.not-applied", {});
    this.#set({ notAppliedVersion: last.version });
  }

  /** The person's check: always a fresh one, after any background check finishes. */
  async #requestedCheck(): Promise<DesktopUpdateState> {
    while (this.#operation) await this.#operation;
    // Until the main computer's version is read there is no feed to check: the state says whom
    // this copy waits for, which is the answer, not an error.
    if (this.#enabled && this.#checkable() && !this.#pending) await this.#check(true);
    return this.#state;
  }

  async #queryFeed(): Promise<Awaited<ReturnType<typeof autoUpdater.checkForUpdates>>> {
    // The main computer's version decides what this copy may install: until then, no feed.
    if (this.#pending)
      throw new Error("Waiting for the version on the computer your agents run on.");
    this.#lastCheckAt = Date.now();
    this.#log("desktop.update.checking", {});
    let resolvedInsiderUrl: string | null = null;
    if (!this.#pin && this.#state.channel === "beta" && this.#updates) {
      let resolved: ResolvedInsiderRelease;
      try {
        resolved = await this.#resolveInsiderVersion({
          updates: this.#updates,
          currentVersion: this.#state.currentVersion,
        });
      } catch (error) {
        const failure = updateFailureFields(error);
        this.#log("desktop.update.failed", failure);
        this.#onFailure?.({ reason: failure.reason, phase: "check" });
        throw error;
      }
      if (resolved.version === null) {
        const observed = resolved.latestObservedVersion;
        const reportedVersion =
          observed && supersedesVersion(this.#state.currentVersion, observed)
            ? observed
            : this.#state.currentVersion;
        this.#checking = true;
        try {
          return {
            isUpdateAvailable: false,
            updateInfo: { version: reportedVersion },
          } as Awaited<ReturnType<typeof autoUpdater.checkForUpdates>>;
        } finally {
          this.#checking = false;
        }
      }
      resolvedInsiderUrl = desktopReleaseFeedUrl(this.#updates, resolved.version);
      if (!resolvedInsiderUrl) {
        const error = new Error(`Invalid Insider release version: ${resolved.version}`);
        const failure = updateFailureFields(error);
        this.#log("desktop.update.failed", failure);
        this.#onFailure?.({ reason: failure.reason, phase: "check" });
        throw error;
      }
    }
    this.#applyFeed(resolvedInsiderUrl);
    const feed = this.#feedKey();
    this.#checking = true;
    try {
      const result = await autoUpdater.checkForUpdates();
      if (result?.isUpdateAvailable) this.#offer = { feed, version: result.updateInfo.version };
      return result;
    } finally {
      this.#checking = false;
    }
  }

  /** What offers and downloads belong to: the channel's feed, or one pinned release. */
  #feedKey(): string {
    return desktopFeedKey({ pin: this.#pin, pending: this.#pending, channel: this.#state.channel });
  }

  /** The feed the main computer last read calls for, which `#applyLeader` moves this copy to. */
  #desiredFollow(): { pin: string | null; pending: boolean; channel: DesktopUpdateChannel } {
    const leader = this.#leader;
    const channel = leader?.channel ?? this.#state.channel;
    if (!leader) return { pin: null, pending: false, channel };
    if (leader.version === null) return { pin: null, pending: true, channel };
    const pin =
      desktopFollowRelation(this.#state.currentVersion, leader.version) !== "unknown" &&
      this.#updates &&
      desktopReleaseFeedUrl(this.#updates, leader.version)
        ? leader.version
        : null;
    // A release this copy cannot pin is one it cannot match: wait rather than take the channel's.
    return { pin, pending: pin === null, channel };
  }

  /** False while a change of main computer or its version waits to be applied. */
  #settled(): boolean {
    const desired = this.#desiredFollow();
    return desktopFeedKey(desired) === this.#feedKey() && desired.channel === this.#state.channel;
  }

  #recordRecoveryFloor(version: string): void {
    const feed = this.#feedKey();
    if (
      !this.#recoveryFloor ||
      this.#recoveryFloor.feed !== feed ||
      supersedesVersion(version, this.#recoveryFloor.version)
    ) {
      this.#recoveryFloor = { feed, version };
    }
  }

  async #retainedDownloadStatus(): Promise<
    | { readonly status: "none" }
    | { readonly status: "missing"; readonly version: string }
    | { readonly status: "ready"; readonly version: string }
  > {
    if (!this.#downloaded || this.#downloaded.feed !== this.#feedKey()) return { status: "none" };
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
      this.#recoveryFloor?.feed === this.#feedKey() ? this.#recoveryFloor.version : null;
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
        status: this.#notAvailableStatus(latestVersion),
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
    const offer = this.#offer;
    const expected = this.#state.availableVersion;
    if (
      !offer ||
      offer.feed !== this.#feedKey() ||
      !expected ||
      !sameVersion(offer.version, expected) ||
      (this.#pin !== null && !sameVersion(offer.version, this.#pin)) ||
      !this.#settled()
    ) {
      // electron-updater would download an offer from another feed: a channel or main computer
      // this copy no longer follows, or a newer release than the one it follows.
      this.#log("desktop.update.offer-stale", {});
      this.#offer = null;
      const previous = this.#downloaded;
      if (options?.restoreOnFailure && previous && previous.feed === this.#feedKey())
        this.#set({
          status: "downloaded",
          availableVersion: previous.version,
          latestVersion: this.#state.latestVersion ?? previous.version,
          downloadPercent: null,
          failed: null,
        });
      else if (this.#state.status === "downloading") this.#failDownload();
      return;
    }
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
          if (options?.restoreOnFailure && previous.feed === this.#feedKey()) {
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
      // A follower keeps its main computer's channel, whoever asks: the person or a remote update.
      if (this.#leader)
        throw new Error(`Beta updates are set on ${this.#leader.name} for all your computers.`);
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
      this.#set({ channel });
      if (this.#recoveryFloor?.feed !== this.#feedKey()) this.#recoveryFloor = null;
      if (this.#enabled) await this.#performCheck(true);
    });
    return this.#state;
  }

  check(): Promise<DesktopUpdateState> {
    return this.#reserve("local", () => this.#requestedCheck());
  }

  setChannel(channel: DesktopUpdateChannel): Promise<DesktopUpdateState> {
    if (this.#leader)
      return Promise.reject(
        new Error(`Beta updates are set on ${this.#leader.name} for all your computers.`),
      );
    if (this.#state.status === "downloading")
      return Promise.reject(
        new Error("Wait for the current download to finish before changing update channel."),
      );
    return this.#reserve("local", () => this.#setChannel(channel));
  }

  async #downloadWithFloor(refresh: boolean): Promise<void> {
    const minimumVersion =
      this.#recoveryFloor?.feed === this.#feedKey() ? this.#recoveryFloor.version : undefined;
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
        ? { feed: this.#feedKey(), version: this.#state.availableVersion }
        : null;
    while (this.#operation) await this.#operation;
    if (this.#stopped) throw new Error("The desktop update is no longer ready.");
    if (
      priorStaged &&
      this.#state.status === "available" &&
      this.#feedKey() === priorStaged.feed &&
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
    // The main computer changed while this restart waited: its staged release may not be the one.
    if (!this.#settled()) throw new Error("The desktop update is no longer ready.");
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

  /**
   * Points electron-updater at the channel's feed, or while following at the one release the
   * main computer runs: its metadata file is named by that release's own channel.
   */
  #applyFeed(resolvedInsiderUrl: string | null = null): void {
    const track = this.#pin ? resolveDesktopAppBranding(this.#pin).track : this.#state.channel;
    const url =
      this.#pin && this.#updates
        ? desktopReleaseFeedUrl(this.#updates, this.#pin)
        : resolvedInsiderUrl;
    if (url && this.#providerFeedUrl !== url) {
      autoUpdater.setFeedURL({ provider: "generic", url, useMultipleRangeRequest: false });
      this.#providerFeedUrl = url;
    } else if (!url && this.#providerFeedUrl !== null && this.#updates) {
      // The staged app-update.yml's provider; its signing and cache settings are read from disk.
      autoUpdater.setFeedURL({
        provider: "github",
        owner: this.#updates.owner,
        repo: this.#updates.repo,
        ...(this.#updates.host ? { host: this.#updates.host } : {}),
      });
      this.#providerFeedUrl = null;
    }
    autoUpdater.channel = track === "stable" ? "latest" : "insider";
    autoUpdater.allowPrerelease = track === "beta";
    // The channel setter enables downgrades; this must come last.
    autoUpdater.allowDowngrade = false;
  }

  /**
   * Follows the account's main computer, or with null stops following it. Its channel becomes
   * this copy's, its release is the only one this copy downloads, and while this copy is behind
   * it downloads that release on its own; the background update installs it.
   */
  follow(leader: DesktopUpdateLeader | null): void {
    if (this.#stopped) return;
    this.#leader = leader;
    const follows = leader ? this.#followsFor(leader) : null;
    const previous = this.#state.follows ?? null;
    if (
      previous?.name !== follows?.name ||
      previous?.version !== follows?.version ||
      previous?.relation !== follows?.relation ||
      previous?.reachable !== follows?.reachable
    )
      this.#set({ follows });
    // The same release read again only retries a failed download once it is due; the hourly
    // check retries regardless.
    if (this.#settled() && Date.now() < this.#followRetryAt) return;
    this.#reconcileFollow();
  }

  #followsFor(leader: DesktopUpdateLeader): DesktopUpdateFollows {
    return {
      name: leader.name,
      version: leader.version,
      relation:
        leader.version === null
          ? "unknown"
          : desktopFollowRelation(this.#state.currentVersion, leader.version),
      reachable: leader.reachable,
    };
  }

  /** One pass at a time; a change while one runs gets one more pass. */
  #reconcileFollow(): void {
    if (!this.#enabled || this.#stopped) return;
    if (this.#following) {
      this.#followAgain = true;
      return;
    }
    this.#following = (async () => {
      do {
        this.#followAgain = false;
        try {
          await this.#reserve("local", () => this.#applyLeader());
        } catch {
          this.#log("desktop.update.follow-deferred", {});
          // A remote update holds the updater: apply the change once it lets go.
          const remote = this.#reservation?.owner === "remote" ? this.#reservation.done : null;
          if (remote && !this.#stopped) {
            await remote;
            this.#followAgain = true;
          }
        }
      } while (this.#followAgain && !this.#stopped);
    })().finally(() => {
      this.#following = null;
    });
  }

  async #applyLeader(): Promise<void> {
    while (this.#operation) await this.#operation;
    await this.#installRecordRead;
    if (this.#stopped) return;
    const desired = this.#desiredFollow();
    const wasFollowing = this.#pin !== null || this.#pending;
    if (!this.#settled()) {
      await this.#exclusive(async () => {
        if (desired.channel !== this.#state.channel)
          await this.#preference
            .save(desired.channel)
            .catch(() => this.#log("desktop.update.channel-save-failed", {}));
        this.#pin = desired.pin;
        this.#pending = desired.pending;
        // Another feed: what the last one offered or staged is not this copy's to install.
        this.#set({
          channel: desired.channel,
          status: "idle",
          availableVersion: null,
          latestVersion: null,
          downloadPercent: null,
          failed: null,
        });
      });
      if (this.#stopped) return;
      if (!desired.pin && !desired.pending && wasFollowing) {
        await this.#check(false);
        return;
      }
    }
    const pin = this.#pin;
    if (!pin) return;
    const relation = this.#state.follows?.relation;
    if (relation === "matched" || relation === "ahead") {
      const status = relation === "matched" ? "up-to-date" : "ahead";
      if (this.#state.status !== status || this.#state.latestVersion !== pin)
        this.#set({
          status,
          availableVersion: null,
          latestVersion: pin,
          downloadPercent: null,
          failed: null,
        });
      return;
    }
    // A restart to this release may still be installing, or already left the old version
    // running: either way, downloading it again on its own could relaunch in a loop.
    if (
      (this.#installPending && sameVersion(this.#installPending, pin)) ||
      (this.#state.notAppliedVersion && sameVersion(this.#state.notAppliedVersion, pin))
    )
      return;
    if (this.#state.status === "downloaded" && (await this.#retainedDownloadForChannel())) return;
    this.#followRetryAt = Date.now() + desktopFollowRetryMs;
    // Always a fresh read first: what electron-updater holds may be an offer this copy refused.
    await this.#check(false);
    await this.#downloadWithFloor(false);
  }

  /** With downgrades disabled, an unavailable unequal version is older. */
  #notAvailableStatus(latestVersion: string | null): "ahead" | "up-to-date" {
    if (!latestVersion || latestVersion === this.#state.currentVersion) return "up-to-date";
    if (this.#pin && this.#state.follows?.relation === "matched") return "up-to-date";
    return "ahead";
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
          this.#recoveryFloor?.feed === this.#feedKey() ? this.#recoveryFloor.version : null;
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
          status: this.#notAvailableStatus(latestVersion),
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
    if (version) this.#downloaded = { feed: this.#feedKey(), version, filePath };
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
