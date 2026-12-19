// Target names and release URL shapes adapted from T3 Code's antigravityCliRelease.ts.
import { z } from "zod";

/** Google's own channel: the manifests the Antigravity CLI's auto-updater reads. */
export const antigravityManifestBase =
  "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests";

/**
 * The oldest release Opensteer runs. 1.5.16 replaced the Python/PAR runtime
 * with the standalone Go CLI, fixed Claude thinking-signature corruption on
 * resume, and steers a running turn natively.
 */
export const antigravityMinimumVersion = "1.5.16";
/** First release that supports `session/prompt` native turn steering. */
export const antigravityPromptSteerMinVersion = "1.5.0";
/** First release that honors `_meta.antigravity.eagerMcpServers`. */
export const antigravityEagerMcpMinVersion = "1.5.26";

export type AntigravityVersionTuple = readonly [number, number, number];

export type AntigravityTarget =
  | "darwin_amd64"
  | "darwin_arm64"
  | "linux_amd64"
  | "linux_amd64_musl"
  | "linux_arm64"
  | "linux_arm64_musl"
  | "windows_amd64"
  | "windows_arm64";

/** Where Google publishes each target's file, below its `<version>-<build>/` folder. */
const releasePaths: Readonly<Record<AntigravityTarget, string>> = {
  darwin_amd64: "darwin-x64/cli_mac_x64.tar.gz",
  darwin_arm64: "darwin-arm/cli_mac_arm64.tar.gz",
  linux_amd64: "linux-x64/cli_linux_x64.tar.gz",
  linux_amd64_musl: "linux-x64-musl/cli_linux_x64_musl.tar.gz",
  linux_arm64: "linux-arm/cli_linux_arm64.tar.gz",
  linux_arm64_musl: "linux-arm-musl/cli_linux_arm64_musl.tar.gz",
  // Windows ships the executable itself, not an archive.
  windows_amd64: "windows-x64/cli_windows_x64.exe",
  windows_arm64: "windows-arm/cli_windows_arm64.exe",
};

export interface AntigravityRelease {
  readonly executableName: "agy.exe" | "antigravity";
  readonly format: "executable" | "tar.gz";
  readonly sha512: string;
  readonly target: AntigravityTarget;
  readonly url: string;
  readonly version: string;
}

const versionPattern = /^\d{1,6}\.\d{1,6}\.\d{1,6}$/u;
const ManifestSchema = z.object({
  sha512: z.string().regex(/^[a-fA-F0-9]{128}$/u),
  url: z.string().max(2_048),
  version: z.string().regex(versionPattern),
});

let muslRuntime: boolean | undefined;

/** A Linux whose Node runtime reports no glibc runs musl (Alpine and friends). */
export function isMuslLinux(): boolean {
  if (process.platform !== "linux") return false;
  muslRuntime ??= !z
    .object({ header: z.object({ glibcVersionRuntime: z.string() }) })
    .safeParse(process.report.getReport()).success;
  return muslRuntime;
}

export function antigravityTarget(
  platform: NodeJS.Platform = process.platform,
  architecture: string = process.arch,
  musl: boolean = platform === "linux" && platform === process.platform && isMuslLinux(),
): AntigravityTarget | undefined {
  if (architecture !== "arm64" && architecture !== "x64") return undefined;
  const cpu = architecture === "x64" ? "amd64" : "arm64";
  if (platform === "darwin") return `darwin_${cpu}`;
  if (platform === "win32") return `windows_${cpu}`;
  if (platform === "linux") return musl ? `linux_${cpu}_musl` : `linux_${cpu}`;
  return undefined;
}

/** Why this computer cannot run Antigravity, when Google publishes no release for it. */
export function antigravityUnavailableReason(
  platform: NodeJS.Platform = process.platform,
  architecture: string = process.arch,
): string | undefined {
  if (antigravityTarget(platform, architecture, false)) return undefined;
  return `Google publishes no Antigravity release for ${platform}-${architecture}, so Antigravity is not available on this computer`;
}

export function parseAntigravityVersion(
  value: string | undefined,
): AntigravityVersionTuple | undefined {
  const match = /^(?:v|agy_acp_server_)?(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?=$|[-+.\s])/u.exec(
    value?.trim() ?? "",
  );
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

export function compareAntigravityVersions(
  left: string | AntigravityVersionTuple,
  right: string | AntigravityVersionTuple,
): number {
  const a =
    typeof left === "string"
      ? (parseAntigravityVersion(left) ?? left.split(".").map(Number))
      : left;
  const b =
    typeof right === "string"
      ? (parseAntigravityVersion(right) ?? right.split(".").map(Number))
      : right;
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return Math.sign(difference);
  }
  return 0;
}

/**
 * Checks semver compatibility (`reported >= max(minimum, antigravityMinimumVersion)`)
 * so minor Antigravity updates keep working while downgrades or pre-1.5.16 binaries fail.
 */
export function isCompatibleAntigravityVersion(
  reported: string | undefined,
  minimum: string = antigravityMinimumVersion,
): boolean {
  const parsedReported = parseAntigravityVersion(reported);
  const parsedMinimum = parseAntigravityVersion(minimum);
  const parsedFloor = parseAntigravityVersion(antigravityMinimumVersion)!;
  if (!parsedReported || !parsedMinimum) return false;
  const required =
    compareAntigravityVersions(parsedMinimum, parsedFloor) >= 0 ? parsedMinimum : parsedFloor;
  return compareAntigravityVersions(parsedReported, required) >= 0;
}

export function antigravityManifestUrl(target: AntigravityTarget): string {
  return `${antigravityManifestBase}/${target}.json`;
}

/**
 * Accepts only a manifest naming this target's file in Google's
 * `antigravity-public` bucket, for exactly the version it states, with a
 * SHA-512 digest. Anything else (another host, platform, version, query
 * string or encoding trick) is refused.
 */
export function parseAntigravityRelease(
  value: unknown,
  target: AntigravityTarget,
): AntigravityRelease | undefined {
  const parsed = ManifestSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const { sha512, url, version } = parsed.data;
  if (compareAntigravityVersions(version, antigravityMinimumVersion) < 0) return undefined;
  let address: URL;
  try {
    address = new URL(url);
  } catch {
    return undefined;
  }
  const expected = new RegExp(
    `^/antigravity-public/antigravity-cli/${version.replaceAll(".", "\\.")}-\\d{1,24}/${releasePaths[target].replaceAll(".", "\\.")}$`,
    "u",
  );
  if (
    address.href !== url ||
    address.protocol !== "https:" ||
    address.host !== "storage.googleapis.com" ||
    address.username !== "" ||
    address.password !== "" ||
    address.search !== "" ||
    address.hash !== "" ||
    !expected.test(address.pathname)
  ) {
    return undefined;
  }
  const windows = target.startsWith("windows_");
  return {
    executableName: windows ? "agy.exe" : "antigravity",
    format: windows ? "executable" : "tar.gz",
    sha512: sha512.toLowerCase(),
    target,
    url,
    version,
  };
}
