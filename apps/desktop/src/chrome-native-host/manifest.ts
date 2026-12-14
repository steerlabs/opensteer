import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, rename, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  opensteerChromeExtensionOrigin,
  opensteerChromeNativeHostName,
} from "@opensteer/protocol/browser-sources";
import { nodeErrorCode } from "@opensteer/shared/nodeError";

export const chromeNativeHostBinaryName = "opensteer-chrome-native-host";
export const chromeNativeHostSocketFilename = "chrome-native.sock";
export const chromeNativeHostManifestFilename = `${opensteerChromeNativeHostName}.json`;

interface ChromiumNativeMessagingBrowser {
  readonly alwaysRegister?: boolean;
  readonly appNames: readonly string[];
  readonly supportSubdir: string;
}

/**
 * Per-user macOS NativeMessagingHosts locations for Chrome and the Chromium-family
 * browsers Opensteer supports (`external-browsers.ts`), plus Chrome Beta/Canary.
 */
const macChromiumBrowsers: readonly ChromiumNativeMessagingBrowser[] = [
  {
    alwaysRegister: true,
    appNames: ["Google Chrome.app"],
    supportSubdir: path.join("Google", "Chrome"),
  },
  {
    appNames: ["Google Chrome Beta.app"],
    supportSubdir: path.join("Google", "Chrome Beta"),
  },
  {
    appNames: ["Google Chrome Canary.app"],
    supportSubdir: path.join("Google", "Chrome Canary"),
  },
  {
    appNames: ["Chromium.app"],
    supportSubdir: "Chromium",
  },
  {
    appNames: ["Brave Browser.app"],
    supportSubdir: path.join("BraveSoftware", "Brave-Browser"),
  },
  {
    appNames: ["Microsoft Edge.app"],
    supportSubdir: "Microsoft Edge",
  },
  {
    appNames: ["Arc.app"],
    supportSubdir: path.join("Arc", "User Data"),
  },
  {
    appNames: ["Vivaldi.app"],
    supportSubdir: "Vivaldi",
  },
  {
    appNames: ["Helium.app"],
    supportSubdir: "net.imput.helium",
  },
];

export function chromeNativeHostSupported(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" || platform === "linux" || platform === "win32";
}

export function chromeNativeHostSocketPath(
  dataDirectory: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    // Keep in sync with desktopPipeName in the Go host.
    const digest = createHash("sha256")
      .update(path.win32.resolve(dataDirectory).toLowerCase())
      .digest("hex")
      .slice(0, 32);
    return `\\\\.\\pipe\\opensteer-chrome-${digest}`;
  }
  return path.join(path.resolve(dataDirectory), chromeNativeHostSocketFilename);
}

export function bundledChromeNativeHostPath(input: {
  readonly arch?: string;
  readonly developmentRoot: string;
  readonly packaged: boolean;
  readonly platform?: NodeJS.Platform;
  readonly resourcesPath?: string;
}): string | null {
  const platform = input.platform ?? process.platform;
  if (!chromeNativeHostSupported(platform)) return null;
  const binary =
    platform === "win32" ? `${chromeNativeHostBinaryName}.exe` : chromeNativeHostBinaryName;
  const target = platform === "win32" ? "windows" : platform;
  const paths = platform === "win32" ? path.win32 : path.posix;
  const arch = input.arch ?? process.arch;
  if (arch !== "arm64" && arch !== "x64") return null;
  if (input.packaged) {
    if (!input.resourcesPath) return null;
    return paths.join(input.resourcesPath, "chrome-native-host", binary);
  }
  return paths.join(
    input.developmentRoot,
    "apps",
    "desktop",
    "generated-native",
    `${target}-${arch === "x64" ? "amd64" : arch}`,
    binary,
  );
}

export function chromeNativeHostManifestJson(helperPath: string): string {
  return `${JSON.stringify(
    {
      name: opensteerChromeNativeHostName,
      description: "Opensteer Chrome sign-ins bridge",
      path: helperPath,
      type: "stdio",
      allowed_origins: [opensteerChromeExtensionOrigin],
    },
    null,
    2,
  )}\n`;
}

export function macOsNativeMessagingDirectories(options?: {
  readonly appRoots?: readonly string[];
  readonly homeDirectory?: string;
  readonly includeAll?: boolean;
}): readonly string[] {
  const homeDirectory = options?.homeDirectory ?? os.homedir();
  const appRoots = options?.appRoots ?? ["/Applications", path.join(homeDirectory, "Applications")];
  const appSupport = path.join(homeDirectory, "Library", "Application Support");
  const directories: string[] = [];
  for (const browser of macChromiumBrowsers) {
    const browserDataDir = path.join(appSupport, browser.supportSubdir);
    const shouldRegister =
      options?.includeAll === true ||
      browser.alwaysRegister === true ||
      existsSync(browserDataDir) ||
      browser.appNames.some((appName) =>
        appRoots.some((root) => existsSync(path.join(root, appName))),
      );
    if (shouldRegister) {
      directories.push(path.join(browserDataDir, "NativeMessagingHosts"));
    }
  }
  return directories;
}

export async function verifyChromeNativeHostExecutable(
  helperPath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<string> {
  if (!path.isAbsolute(helperPath)) {
    throw new Error("Chrome native messaging host path must be absolute.");
  }
  const metadata = await lstat(helperPath);
  if (
    !metadata.isFile() ||
    metadata.isSymbolicLink() ||
    (platform === "win32"
      ? !helperPath.toLowerCase().endsWith(".exe")
      : (metadata.mode & 0o111) === 0)
  ) {
    throw new Error("Chrome native messaging host must be a regular executable file.");
  }
  return await realpath(helperPath);
}

interface ManifestLocations {
  readonly appRoots?: readonly string[];
  readonly homeDirectory?: string;
  readonly platform?: NodeJS.Platform;
}

function manifestDirectories(options: ManifestLocations, includeAll = false): readonly string[] {
  const home = options.homeDirectory ?? os.homedir();
  switch (options.platform ?? process.platform) {
    case "darwin":
      return macOsNativeMessagingDirectories({ ...options, includeAll });
    case "linux": {
      const config =
        (!options.homeDirectory && process.env.XDG_CONFIG_HOME) || path.join(home, ".config");
      const browsers = ["google-chrome", "chromium"];
      for (const browser of [
        "google-chrome-beta",
        "google-chrome-unstable",
        "BraveSoftware/Brave-Browser",
        "microsoft-edge",
        "vivaldi",
      ]) {
        if (includeAll || existsSync(path.join(config, browser))) browsers.push(browser);
      }
      return browsers.map((browser) => path.join(config, browser, "NativeMessagingHosts"));
    }
    case "win32": {
      const local =
        (!options.homeDirectory && process.env.LOCALAPPDATA) || path.join(home, "AppData", "Local");
      return [path.join(local, "Opensteer", "NativeMessagingHosts")];
    }
    default:
      return [];
  }
}

const runRegistry = promisify(execFile);
async function updateWindowsManifestRegistry(manifest: string, remove: boolean): Promise<void> {
  const executable = path.win32.join(
    process.env.SystemRoot ?? "C:\\Windows",
    "System32",
    "reg.exe",
  );
  for (const browser of [
    "Google\\Chrome",
    "Chromium",
    "Microsoft\\Edge",
    "BraveSoftware\\Brave-Browser",
  ]) {
    const key = `HKCU\\Software\\${browser}\\NativeMessagingHosts\\${opensteerChromeNativeHostName}`;
    const run = (args: readonly string[]) =>
      runRegistry(executable, args, { windowsHide: true, timeout: 5000, encoding: "utf8" });
    if (!remove) {
      await run(["add", key, "/ve", "/t", "REG_SZ", "/d", manifest, "/f"]);
      continue;
    }
    // Do not remove a registration another installation has taken over.
    const current = await run(["query", key, "/ve"]).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === 1) return null;
      throw error;
    });
    if (current?.stdout.trimEnd().toLowerCase().endsWith(manifest.toLowerCase())) {
      await run(["delete", key, "/ve", "/f"]);
    }
  }
}

export async function registerChromeNativeMessagingManifests(
  options: ManifestLocations & {
    readonly helperPath: string;
  },
): Promise<readonly string[]> {
  const platform = options.platform ?? process.platform;
  if (!chromeNativeHostSupported(platform)) return [];
  const resolvedHelper = await verifyChromeNativeHostExecutable(options.helperPath, platform);
  const content = chromeNativeHostManifestJson(resolvedHelper);
  const directories = manifestDirectories(options);
  const registered: string[] = [];
  for (const directory of directories) {
    await mkdir(directory, { recursive: true });
    const manifestPath = path.join(directory, chromeNativeHostManifestFilename);
    try {
      const existingStat = await lstat(manifestPath);
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        throw new Error(`Refusing non-regular native messaging manifest at ${manifestPath}`);
      }
      const existing = await readFile(manifestPath, "utf8");
      if (existing === content) {
        registered.push(manifestPath);
        continue;
      }
    } catch (error) {
      if (nodeErrorCode(error) !== "ENOENT") throw error;
    }
    const temporary = path.join(
      directory,
      `.${chromeNativeHostManifestFilename}.${randomUUID()}.tmp`,
    );
    try {
      await writeFile(temporary, content, { mode: 0o644 });
      await rename(temporary, manifestPath);
    } finally {
      await rm(temporary, { force: true });
    }
    registered.push(manifestPath);
  }
  if (platform === "win32") {
    for (const manifest of registered) await updateWindowsManifestRegistry(manifest, false);
  }
  return registered;
}

export async function removeChromeNativeMessagingManifests(
  options: ManifestLocations = {},
): Promise<readonly string[]> {
  const directories = manifestDirectories(options, true);
  const removed: string[] = [];
  for (const directory of directories) {
    const manifestPath = path.join(directory, chromeNativeHostManifestFilename);
    if ((options.platform ?? process.platform) === "win32")
      await updateWindowsManifestRegistry(manifestPath, true);
    try {
      const metadata = await lstat(manifestPath);
      if (metadata.isSymbolicLink() || !metadata.isFile()) continue;
      await unlink(manifestPath);
      removed.push(manifestPath);
    } catch (error) {
      if (nodeErrorCode(error) !== "ENOENT") throw error;
    }
  }
  return removed;
}
