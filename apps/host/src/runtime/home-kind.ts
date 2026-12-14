import type { HostConfig } from "@opensteer/config";
import type { HostHomeKind } from "@opensteer/core";

/**
 * What kind of Home this is, from its own configuration: a managed Home is a
 * Cloud Computer, a networked personal Home a server, and a loopback one the
 * computer it runs on. Any other platform says nothing.
 */
export function personalHomeKind(
  config: Pick<HostConfig, "exposure" | "managedHome">,
  platform: NodeJS.Platform = process.platform,
): HostHomeKind | undefined {
  if (config.managedHome) return "cloud-computer";
  if (config.exposure === "networked") return "server";
  return desktopHomeKinds[platform];
}

const desktopHomeKinds: Partial<Record<NodeJS.Platform, HostHomeKind>> = {
  darwin: "mac",
  linux: "linux",
  win32: "windows",
};

/**
 * The Home kind a health report names: the reports' own words, in which a Windows or Linux
 * computer is still `other`.
 */
export function homeHealthKind(
  config: Pick<HostConfig, "exposure" | "managedHome">,
  platform?: NodeJS.Platform,
): "cloud-computer" | "server" | "mac" | "other" {
  const kind = personalHomeKind(config, platform);
  return kind === "windows" || kind === "linux" || kind === undefined ? "other" : kind;
}

/** The identity option for this Home's kind: nothing when it is none of them. */
export function personalHomeKindOption(
  config: Pick<HostConfig, "exposure" | "managedHome">,
  platform?: NodeJS.Platform,
): { readonly homeKind?: HostHomeKind } {
  const homeKind = personalHomeKind(config, platform);
  return homeKind ? { homeKind } : {};
}
