import type { App, CommandLine } from "electron";
import type { ShutdownLog } from "../app/desktop-shutdown.js";
import type { DesktopEnvironment } from "./desktop-environment.js";
import { linuxApplicationsDirectory, writeAppImageDesktopEntry } from "./linux/desktop-entry.js";
import { linuxPasswordStoreSwitch } from "./linux/secret-storage.js";
import { configureWindowsAppIdentity } from "./windows/app-identity.js";

export interface PreReadyApplication extends Pick<App, "setAppUserModelId" | "setDesktopName"> {
  readonly commandLine: Pick<CommandLine, "appendSwitch" | "getSwitchValue" | "hasSwitch">;
}

/**
 * Chromium features Opensteer turns off on Linux. Chromium's Linux font data service (Chromium 152
 * and later) copies a whole font file into shared memory for every variable-font instance it
 * serves, each Noto CJK collection 30–55 MiB, and Opensteer's browser renders many pages at once;
 * the older font path shares the file. A Chromium without the feature ignores the name.
 */
const linuxDisabledFeatures = ["FontDataServiceLinux"] as const;

/** Feature names in a `--enable-features`/`--disable-features` list, without trials or params. */
function featureNames(list: string): readonly string[] {
  return list.split(",").flatMap((entry) => entry.trim().match(/^\*?([^<:]+)/u)?.[1] ?? []);
}

/**
 * The `--disable-features` value with `features` added, or null when it already has them or the
 * person enabled one on purpose. Chromium keeps only the last such switch, so the value carries
 * everything set before it (`configureElectronBrowserCommandLine` sets one on every platform).
 */
export function mergedDisableFeatures(
  commandLine: Pick<CommandLine, "getSwitchValue">,
  features: readonly string[],
): string | null {
  const existing = commandLine.getSwitchValue("disable-features").trim();
  const enabled = featureNames(commandLine.getSwitchValue("enable-features"));
  const disabled = featureNames(existing);
  const additions = features.filter(
    (feature) => !enabled.includes(feature) && !disabled.includes(feature),
  );
  if (additions.length === 0) return null;
  return [...(existing ? [existing] : []), ...additions].join(",");
}

export interface PreReadyInput {
  readonly application: PreReadyApplication;
  readonly environment: DesktopEnvironment;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly homeDirectory: string;
  /** The app's name in a desktop entry. */
  readonly name: string;
  /** The URL schemes Opensteer's own links use: its sign-in callbacks. */
  readonly schemes: readonly string[];
  readonly log: ShutdownLog;
}

/**
 * What the operating system must know before Electron is ready, since Chromium reads it once at
 * startup. macOS needs nothing here: its identity, keychain and URL schemes come from the bundle.
 */
export function configureDesktopPlatformBeforeReady(input: PreReadyInput): void {
  switch (input.environment.host.os) {
    case "windows":
      configureWindowsAppIdentity(input.application, input.environment.appUserModelId);
      return;
    case "linux":
      configureLinuxBeforeReady(input);
      return;
    case "macos":
    case "unsupported":
      return;
  }
}

function configureLinuxBeforeReady(input: PreReadyInput): void {
  const { application, environment } = input;
  // The desktop entry is the app's identity to the portal, which Chromium reads at startup.
  application.setDesktopName(`${environment.linuxDesktopEntryName}.desktop`);
  const passwordStore = linuxPasswordStoreSwitch(input.env);
  if (passwordStore && !application.commandLine.hasSwitch("password-store")) {
    application.commandLine.appendSwitch("password-store", passwordStore);
  }
  const disableFeatures = mergedDisableFeatures(application.commandLine, linuxDisabledFeatures);
  if (disableFeatures) application.commandLine.appendSwitch("disable-features", disableFeatures);
  if (!environment.host.appImage) return;
  try {
    writeAppImageDesktopEntry({
      applicationsDirectory: linuxApplicationsDirectory(input.env, input.homeDirectory),
      entryName: environment.linuxDesktopEntryName,
      name: input.name,
      appImage: environment.host.appImage,
      schemes: input.schemes,
    });
  } catch (error) {
    // Opensteer still runs; only its links cannot reach it until the entry can be written.
    input.log("desktop.linux.desktop-entry-failed", {
      message: error instanceof Error ? error.message : "failed",
    });
  }
}
