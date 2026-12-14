import {
  defaultHostPlatform,
  type HostOs,
  type HostPlatform,
} from "@opensteer/shared/hostPlatform";

/** The `.desktop` file (without `.desktop`) the deb installs and `package.json`'s `desktopName` names. */
export const linuxDesktopEntryName = "opensteer";
/** Distinct `.desktop` file name for an AppImage so trying one never hides an installed deb's launcher. */
export const linuxAppImageDesktopEntryName = "opensteer-appimage";

const microphoneSettingsUrls: Readonly<Partial<Record<HostOs, string>>> = {
  macos: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  windows: "ms-settings:privacy-microphone",
};

/** What differs between the operating systems the desktop app runs on, decided in one place. */
export interface DesktopEnvironment {
  readonly host: HostPlatform;
  /**
   * The Windows AppUserModelID that taskbar grouping, pinning and notifications key on. It must be
   * the one the installer gives the Start menu shortcut, which electron-builder sets to the app id;
   * a source build has its own so it never groups with an installed Opensteer.
   */
  readonly appUserModelId: string;
  /** The `.desktop` file name, without `.desktop`, Linux desktops know this app by. */
  readonly linuxDesktopEntryName: string;
  /** The system settings page where the person allows the microphone; null where there is none. */
  readonly microphoneSettingsUrl: string | null;
}

export function desktopEnvironment(input: {
  /** The release's application id (`com.opensteer.opensteer`), electron-builder's `appId`. */
  readonly applicationId: string;
  readonly packaged: boolean;
  /** Electron's `process.resourcesPath`, read only for a packaged app. */
  readonly resourcesPath?: string;
  readonly host?: HostPlatform;
}): DesktopEnvironment {
  const host =
    input.host ??
    defaultHostPlatform({ resourcesPath: input.packaged ? (input.resourcesPath ?? null) : null });
  return {
    host,
    appUserModelId: input.packaged ? input.applicationId : `${input.applicationId}.development`,
    linuxDesktopEntryName: host.appImage ? linuxAppImageDesktopEntryName : linuxDesktopEntryName,
    microphoneSettingsUrl: microphoneSettingsUrls[host.os] ?? null,
  };
}
