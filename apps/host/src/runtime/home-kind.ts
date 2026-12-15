import type { HostConfig } from "@opensteer/config";
import type { HostHomeKind, HostHomePlatform, HostRuntimeHomeKind } from "@opensteer/core";

/**
 * What kind of Home this is, from its own configuration: a managed Home is a
 * Cloud Computer, a networked personal Home a server, and a loopback one the
 * computer it runs on. Any other platform says nothing.
 */
export function personalHomeKind(
  config: Pick<HostConfig, "exposure" | "managedHome">,
  platform: NodeJS.Platform = process.platform,
): HostRuntimeHomeKind | undefined {
  if (config.managedHome) return "cloud-computer";
  if (config.exposure === "networked") return "server";
  return desktopHomeKinds[platform];
}

const desktopHomeKinds: Partial<Record<NodeJS.Platform, HostRuntimeHomeKind>> = {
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

const homeKindOptions: Record<
  HostRuntimeHomeKind,
  { readonly homeKind?: HostHomeKind; readonly homePlatform?: HostHomePlatform }
> = {
  "cloud-computer": { homeKind: "cloud-computer" },
  server: { homeKind: "server" },
  mac: { homeKind: "mac" },
  windows: { homePlatform: "windows" },
  linux: { homePlatform: "linux" },
};

/**
 * The identity options for this Home's kind: `homeKind` keeps its existing wire enum for older
 * strict clients, while Windows and Linux loopback Homes advertise additively via `homePlatform`.
 */
export function personalHomeKindOption(
  config: Pick<HostConfig, "exposure" | "managedHome">,
  platform?: NodeJS.Platform,
): { readonly homeKind?: HostHomeKind; readonly homePlatform?: HostHomePlatform } {
  const runtimeHome = personalHomeKind(config, platform);
  return runtimeHome ? homeKindOptions[runtimeHome] : {};
}
