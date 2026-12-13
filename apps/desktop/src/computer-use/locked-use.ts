import {
  DesktopLockedUseStatusSchema,
  type DesktopLockedUseStatus,
} from "@opensteer/protocol/desktop";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  defaultSignedHelperRun,
  signedHelperSignaturePolicy,
  verifySignedHelperSignature,
  type SignedHelperIdentity,
  type SignedHelperProcess,
} from "../signed-helpers/signed-helper.js";
import { opensteerDeveloperIdRequirement } from "../signed-helpers/developer-id.js";
import { verifyBundledComputerUseHelper } from "./helper-install.js";
import {
  computerUseLockedUseInstallerAppName,
  computerUseLockedUseInstallerAppPath,
  computerUseLockedUseInstallerExecutableName,
  computerUseLockedUseInstallerExecutablePath,
} from "./helper-paths.js";

const unsignedDetail = "Locked Use is available only in a Developer ID signed Opensteer build.";
const unsupportedDetail = "Locked Use is available only on macOS.";
const execFileAsync = promisify(execFile);
const maximumInstallerOutputBytes = 64 * 1_024;

export interface LockedUseProcess {
  (
    file: string,
    arguments_: readonly string[],
    timeoutMs: number,
  ): Promise<{ readonly stdout: string; readonly stderr: string }>;
}

export interface LockedUseCommandOptions {
  readonly bundledHelperPath: string;
  readonly platform?: NodeJS.Platform;
  readonly commandRun?: LockedUseProcess;
  readonly signatureRun?: SignedHelperProcess;
  /** Null only for a development build, which must never install an authorization plug-in. */
  readonly teamId: string | null;
}

/**
 * Reads the native installer's fail-closed view of both the bundle on disk and
 * `system.login.screensaver`. Executing it is safe only after the containing
 * helper bundle's complete signature has been verified.
 */
export async function readLockedUseStatus(
  options: LockedUseCommandOptions,
): Promise<DesktopLockedUseStatus> {
  if ((options.platform ?? process.platform) !== "darwin") {
    return { state: "unavailable", detail: unsupportedDetail };
  }
  if (options.teamId === null) return { state: "unavailable", detail: unsignedDetail };
  try {
    await verifyBundledComputerUseHelper({
      bundledAppPath: options.bundledHelperPath,
      ...(options.signatureRun === undefined ? {} : { run: options.signatureRun }),
      teamId: options.teamId,
    });
    await verifyLockedUseInstaller(options);
    return await runLockedUseCommand(options, "status");
  } catch (error) {
    return {
      state: "unavailable",
      detail: error instanceof Error ? error.message.slice(0, 500) : "Locked Use is unavailable.",
    };
  }
}

/**
 * Changes the system rule only through the signed nested installer. The
 * installer presents macOS's administrator authorization UI and its root tool
 * independently verifies every resource before changing anything.
 */
export async function setLockedUseEnabled(
  options: LockedUseCommandOptions,
  enabled: boolean,
): Promise<DesktopLockedUseStatus> {
  if ((options.platform ?? process.platform) !== "darwin") {
    return { state: "unavailable", detail: unsupportedDetail };
  }
  if (options.teamId === null) return { state: "unavailable", detail: unsignedDetail };
  await verifyBundledComputerUseHelper({
    bundledAppPath: options.bundledHelperPath,
    ...(options.signatureRun === undefined ? {} : { run: options.signatureRun }),
    teamId: options.teamId,
  });
  await verifyLockedUseInstaller(options);
  return await runLockedUseCommand(options, enabled ? "install" : "uninstall");
}

async function runLockedUseCommand(
  options: LockedUseCommandOptions,
  command: "install" | "status" | "uninstall",
): Promise<DesktopLockedUseStatus> {
  const run = options.commandRun ?? defaultLockedUseRun;
  const executable = computerUseLockedUseInstallerExecutablePath(options.bundledHelperPath);
  const { stdout, stderr } = await run(
    executable,
    [command],
    command === "status" ? 10_000 : 5 * 60_000,
  );
  if (stderr.trim()) {
    throw new Error(`The Locked Use installer reported an error: ${stderr.trim().slice(0, 500)}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch (error) {
    throw new Error("The Locked Use installer returned an unreadable answer.", { cause: error });
  }
  return DesktopLockedUseStatusSchema.parse(value);
}

const lockedUseInstallerIdentity: SignedHelperIdentity = {
  appName: computerUseLockedUseInstallerAppName,
  bundleId: "com.opensteer.computer-use.locked-use-installer",
  executableName: computerUseLockedUseInstallerExecutableName,
  label: "Locked Use installer",
  lockBusy: () => new Error("Locked Use installation is already changing."),
  logPrefix: "desktop.computer-use.locked-use-installer",
  notBuiltMessage: "This Opensteer build does not contain the Locked Use installer.",
  peerLabel: "Locked Use installer",
  requirement: (teamId) =>
    opensteerDeveloperIdRequirement(teamId, "com.opensteer.computer-use.locked-use-installer"),
  unsupportedPlatformMessage: unsupportedDetail,
};

async function verifyLockedUseInstaller(options: LockedUseCommandOptions): Promise<void> {
  await verifySignedHelperSignature(
    options.signatureRun ?? defaultSignedHelperRun,
    computerUseLockedUseInstallerAppPath(options.bundledHelperPath),
    lockedUseInstallerIdentity,
    signedHelperSignaturePolicy(options.teamId),
  );
}

const defaultLockedUseRun: LockedUseProcess = async (file, arguments_, timeoutMs) => {
  const { stdout, stderr } = await execFileAsync(file, [...arguments_], {
    encoding: "utf8",
    maxBuffer: maximumInstallerOutputBytes,
    timeout: timeoutMs,
  });
  return { stdout, stderr };
};
