import { readFileSync } from "node:fs";
import path from "node:path";

/** The desktop operating systems Opensteer is built for, as product code names them. */
export type HostOs = "macos" | "windows" | "linux" | "unsupported";

/** The C library a Linux process runs against. */
export type LinuxLibc = "glibc" | "musl";

/**
 * How the running app was installed on Linux: an AppImage, or the distribution package whose type
 * electron-builder records in `resources/package-type`.
 */
export type LinuxPackaging = "appimage" | "deb" | "rpm" | "pacman";

/** What platform-specific code branches on, read once from the process that runs it. */
export interface HostPlatform {
  readonly os: HostOs;
  readonly platform: NodeJS.Platform;
  readonly arch: NodeJS.Architecture;
  /** Linux only; null elsewhere. */
  readonly linuxLibc: LinuxLibc | null;
  /** The AppImage file this process runs from (`$APPIMAGE`), on Linux only; null elsewhere. */
  readonly appImage: string | null;
  /** How this Linux install was packaged; null elsewhere, and for a source run or an unknown package. */
  readonly packaging: LinuxPackaging | null;
}

/** Where `defaultHostPlatform` reads from; each defaults to the running process. */
export interface HostPlatformSources {
  readonly platform?: NodeJS.Platform;
  readonly arch?: NodeJS.Architecture;
  readonly env?: Readonly<Record<string, string | undefined>>;
  /** A packaged Electron app's `process.resourcesPath`; null or absent for anything else. */
  readonly resourcesPath?: string | null;
  readonly readFile?: (file: string) => string;
  /** The running glibc's version; undefined when the process does not run on glibc. */
  readonly glibcVersion?: () => string | undefined;
}

const linuxPackageTypes: ReadonlySet<string> = new Set<LinuxPackaging>(["deb", "rpm", "pacman"]);

export function hostOs(platform: NodeJS.Platform): HostOs {
  switch (platform) {
    case "darwin":
      return "macos";
    case "win32":
      return "windows";
    case "linux":
      return "linux";
    default:
      return "unsupported";
  }
}

/**
 * This host as platform code sees it. Off Linux it reads nothing but the platform and the
 * architecture, so macOS and Windows pay nothing for the Linux facts.
 */
export function defaultHostPlatform(sources: HostPlatformSources = {}): HostPlatform {
  const platform = sources.platform ?? process.platform;
  const arch = sources.arch ?? process.arch;
  const os = hostOs(platform);
  if (os !== "linux")
    return { os, platform, arch, linuxLibc: null, appImage: null, packaging: null };
  const appImage = absolutePosixPath((sources.env ?? process.env).APPIMAGE);
  return {
    os,
    platform,
    arch,
    linuxLibc: (sources.glibcVersion ?? runningGlibcVersion)() === undefined ? "musl" : "glibc",
    appImage,
    packaging: appImage
      ? "appimage"
      : linuxPackageType(sources.resourcesPath ?? null, sources.readFile ?? readUtf8),
  };
}

function linuxPackageType(
  resourcesPath: string | null,
  readFile: (file: string) => string,
): LinuxPackaging | null {
  if (!resourcesPath) return null;
  try {
    const type = readFile(path.posix.join(resourcesPath, "package-type")).trim();
    return linuxPackageTypes.has(type) ? (type as LinuxPackaging) : null;
  } catch {
    return null;
  }
}

function absolutePosixPath(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && path.posix.isAbsolute(trimmed) ? trimmed : null;
}

function runningGlibcVersion(): string | undefined {
  try {
    const report = process.report.getReport() as {
      readonly header?: { readonly glibcVersionRuntime?: unknown };
    };
    const version = report.header?.glibcVersionRuntime;
    return typeof version === "string" ? version : undefined;
  } catch {
    return undefined;
  }
}

function readUtf8(file: string): string {
  return readFileSync(file, "utf8");
}
