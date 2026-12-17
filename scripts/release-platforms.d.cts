export type ReleasePlatform = "mac-arm64" | "win-x64";
export type ReleaseChannel = "stable" | "beta";

export const COMBINED_PLATFORMS: readonly ["mac-arm64", "win-x64"];
export const LEGACY_PLATFORMS: readonly ["mac-arm64"];
export const WINDOWS_INSTALLER_NAME: "Opensteer-win-x64-setup.exe";
export const WINDOWS_BLOCKMAP_NAME: "Opensteer-win-x64-setup.exe.blockmap";

export function windowsFeedName(channel: ReleaseChannel): "insider.yml" | "latest.yml";
export function windowsAssetsFor(channel: ReleaseChannel): string[];
export function samePlatforms(a: readonly unknown[], b: readonly unknown[]): boolean;
/** Throws unless the manifest names no platforms (Mac only) or exactly COMBINED_PLATFORMS. */
export function platformsOf(manifest: unknown): ReleasePlatform[];
