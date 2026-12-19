import {
  opensteerAppleTeamId,
  opensteerDeveloperIdRequirement,
} from "../signed-helpers/developer-id.js";
import { developmentTrust } from "../signed-helpers/signing-build.js";
import {
  ensureSignedHelperInstalled,
  type InstalledSignedHelper,
  type SignedHelperDeadline,
  type SignedHelperIdentity,
  type SignedHelperProcess,
} from "../signed-helpers/signed-helper.js";
import {
  appleDataHelperAppName,
  appleDataHelperAppPath,
  appleDataHelperBundleId,
  appleDataHelperExecutableName,
  appleDataHelperLockPath,
  appleDataHelperNotBuiltMessage,
  appleDataHelperRoot,
} from "./paths.js";

/** Null only for a development desktop, where an ad-hoc helper is allowed. */
export function appleDataHelperTeamId(development: boolean): string | null {
  return developmentTrust && development ? null : opensteerAppleTeamId;
}

/** `Opensteer Apple Data.app` as the shared install, lock and launch steps name it. */
export function appleDataHelperIdentity(development: boolean): SignedHelperIdentity {
  return {
    appName: appleDataHelperAppName,
    bundleId: appleDataHelperBundleId(development),
    executableName: appleDataHelperExecutableName,
    label: appleDataHelperExecutableName,
    lockBusy: () =>
      new Error(
        "Another Opensteer is starting or updating Opensteer Apple Data. Try again shortly.",
      ),
    logPrefix: "desktop.apple-data.helper",
    notBuiltMessage: appleDataHelperNotBuiltMessage,
    peerLabel: appleDataHelperExecutableName,
    requirement: (teamId) =>
      opensteerDeveloperIdRequirement(teamId, appleDataHelperBundleId(development)),
    unsupportedPlatformMessage: "Opensteer Apple Data runs only on macOS.",
  };
}

export async function ensureAppleDataHelperInstalled(options: {
  readonly bundledAppPath: string;
  readonly deadline: SignedHelperDeadline;
  readonly development: boolean;
  readonly homeDirectory?: string | undefined;
  readonly log?: ((event: string, fields?: Readonly<Record<string, string>>) => void) | undefined;
  readonly run?: SignedHelperProcess | undefined;
}): Promise<InstalledSignedHelper> {
  const { development, homeDirectory } = options;
  return await ensureSignedHelperInstalled({
    bundledAppPath: options.bundledAppPath,
    deadline: options.deadline,
    identity: appleDataHelperIdentity(development),
    ...(options.log === undefined ? {} : { log: options.log }),
    paths: {
      app: appleDataHelperAppPath(development, homeDirectory),
      lock: appleDataHelperLockPath(development, homeDirectory),
      root: appleDataHelperRoot(development, homeDirectory),
    },
    ...(options.run === undefined ? {} : { run: options.run }),
    teamId: appleDataHelperTeamId(development),
  });
}
