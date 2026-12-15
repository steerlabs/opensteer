import type { DesktopUpdates, readEmbeddedDesktopRelease } from "../config.js";

type Release = ReturnType<typeof readEmbeddedDesktopRelease>;

/** The release platforms that update themselves: Squirrel.Mac, the NSIS installer, and the
 * Linux AppImage and `.deb`. */
const updatingPlatforms = new Set(["darwin/arm64", "win32/amd64", "linux/amd64"]);

/** Apply once while staging; runtime configuration never reads the build environment. */
export function stageDesktopUpdatePolicy(
  release: Release,
  operatingSystem: string,
  architecture: string,
  hostOverride: string | undefined,
): Release {
  const { updates, ...withoutUpdates } = release;
  if (operatingSystem === "development") {
    // Non-release packages never update themselves or reach production services.
    const { accountUrl: _account, portalUrl: _portal, ...development } = withoutUpdates;
    return development;
  }
  // Signing in is how anyone uses Opensteer: a release always has the account to sign in to.
  // Only a development package (above) or a source build runs without one.
  if (!withoutUpdates.accountUrl)
    throw new Error("A desktop release must name its Opensteer account address.");
  if (!updates || !updatingPlatforms.has(`${operatingSystem}/${architecture}`))
    return withoutUpdates;
  const host = hostOverride?.trim();
  if (host && !/^[a-zA-Z0-9.-]+(?::[0-9]+)?$/u.test(host))
    throw new Error("Desktop update GitHub host must be a hostname with an optional port.");
  return { ...withoutUpdates, updates: { ...updates, ...(host ? { host } : {}) } };
}

export function desktopUpdateFeed(updates: DesktopUpdates): string {
  return `https://${updates.host ?? "github.com"}/${updates.owner}/${updates.repo}`;
}

/**
 * JSON scalars are also YAML scalars; quote the test host, including its port. A Windows feed
 * names the Authenticode publisher its installers are signed by: the NSIS updater refuses a
 * downloaded installer signed by anyone else, and checks nothing without it.
 */
export function desktopAppUpdateYaml(updates: DesktopUpdates, windowsPublisher?: string): string {
  return Object.entries({
    provider: "github",
    owner: updates.owner,
    repo: updates.repo,
    ...(updates.host ? { host: updates.host } : {}),
    ...(windowsPublisher ? { publisherName: [windowsPublisher] } : {}),
    updaterCacheDirName: "opensteer-updater",
  })
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`)
    .join("");
}
