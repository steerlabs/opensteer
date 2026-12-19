export const OPENCODE_MIN_MAJOR_VERSION = 2;
export const OPENCODE_SUPPORTED_VERSION_RANGE = ">=2.0.0 <3.0.0";

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
}

export interface OpencodeServerCapabilities {
  /** OpenCode >= 2.2.1 exposes `/api/shell` endpoints. */
  readonly shellApi: boolean;
  /** OpenCode >= 2.2.5 exposes native goals RPC. */
  readonly nativeGoals: boolean;
  /** OpenCode >= 2.2.6 connects dynamic `/api/experimental/mcp/:server` immediately and lists shell/image jobs. */
  readonly dynamicMcpImmediateConnect: boolean;
  readonly shellJobs: boolean;
  /** OpenCode >= 2.3.1 supports codemode script discovery. */
  readonly scriptDiscovery: boolean;
}

const semverPattern = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/u;

export function parseOpencodeVersion(version: string): ParsedSemver | null {
  const match = semverPattern.exec(version.trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (
    !Number.isSafeInteger(major) ||
    !Number.isSafeInteger(minor) ||
    !Number.isSafeInteger(patch)
  ) {
    return null;
  }
  const prerelease = match[4]
    ? match[4].split(".").map((part) => (/^\d+$/u.test(part) ? Number(part) : part))
    : [];
  return { major, minor, patch, prerelease };
}

export function compareOpencodeVersion(left: string, right: string): number {
  const a = parseOpencodeVersion(left);
  const b = parseOpencodeVersion(right);
  if (!a || !b) return left.localeCompare(right);
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const aPart = a.prerelease[index];
    const bPart = b.prerelease[index];
    if (aPart === undefined) return -1;
    if (bPart === undefined) return 1;
    if (aPart === bPart) continue;
    if (typeof aPart === "number" && typeof bPart === "number") return aPart - bPart;
    if (typeof aPart === "number") return -1;
    if (typeof bPart === "number") return 1;
    return aPart.localeCompare(bPart);
  }
  return 0;
}

export function isSupportedOpencodeVersion(version: string): boolean {
  const parsed = parseOpencodeVersion(version);
  return parsed !== null && parsed.major === OPENCODE_MIN_MAJOR_VERSION;
}

export function opencodeServerCapabilities(version: string): OpencodeServerCapabilities {
  return {
    shellApi: compareOpencodeVersion(version, "2.2.1") >= 0,
    nativeGoals: compareOpencodeVersion(version, "2.2.5") >= 0,
    dynamicMcpImmediateConnect: compareOpencodeVersion(version, "2.2.6") >= 0,
    shellJobs: compareOpencodeVersion(version, "2.2.6") >= 0,
    scriptDiscovery: compareOpencodeVersion(version, "2.3.1") >= 0,
  };
}
