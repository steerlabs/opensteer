/**
 * The platforms a desktop release ships, shared by the release planner and the publisher.
 * `release.json` without `platforms` is a Mac-only release (every release before Windows);
 * a release that ships Windows names exactly ["mac-arm64", "win-x64"]. Any other value is
 * refused, so a manifest cannot silently claim or drop a platform.
 *
 * Node built-ins only: .github/scripts/release-plan.mjs loads this before `pnpm install`.
 */
const MAC = "mac-arm64";
const WINDOWS = "win-x64";
const COMBINED_PLATFORMS = Object.freeze([MAC, WINDOWS]);
const LEGACY_PLATFORMS = Object.freeze([MAC]);
const WINDOWS_INSTALLER_NAME = "Opensteer-win-x64-setup.exe";
const WINDOWS_BLOCKMAP_NAME = `${WINDOWS_INSTALLER_NAME}.blockmap`;

/** electron-updater's NSIS feed: `<channel>.yml`, where Beta's channel is `insider`. */
function windowsFeedName(channel) {
  if (channel !== "beta" && channel !== "stable")
    throw new Error(`Unknown release channel ${JSON.stringify(channel)}`);
  return channel === "beta" ? "insider.yml" : "latest.yml";
}

function windowsAssetsFor(channel) {
  return [WINDOWS_INSTALLER_NAME, WINDOWS_BLOCKMAP_NAME, windowsFeedName(channel)];
}

function samePlatforms(a, b) {
  return (
    Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === b.length &&
    a.every((platform, index) => platform === b[index])
  );
}

function platformsOf(manifest) {
  if (manifest === null || typeof manifest !== "object" || Array.isArray(manifest))
    throw new Error("A release manifest must be an object");
  const { platforms } = manifest;
  if (platforms === undefined) return [...LEGACY_PLATFORMS];
  if (samePlatforms(platforms, COMBINED_PLATFORMS)) return [...COMBINED_PLATFORMS];
  throw new Error(
    `Unsupported release platforms ${JSON.stringify(platforms)}: a release names none (Mac only) or exactly ${JSON.stringify(COMBINED_PLATFORMS)}`,
  );
}

module.exports = {
  COMBINED_PLATFORMS,
  LEGACY_PLATFORMS,
  WINDOWS_BLOCKMAP_NAME,
  WINDOWS_INSTALLER_NAME,
  platformsOf,
  samePlatforms,
  windowsAssetsFor,
  windowsFeedName,
};
