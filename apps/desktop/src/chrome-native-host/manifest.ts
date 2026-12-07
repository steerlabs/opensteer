import { randomUUID } from "node:crypto";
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

export function chromeNativeHostSocketPath(dataDirectory: string): string {
  return path.join(path.resolve(dataDirectory), chromeNativeHostSocketFilename);
}

export function bundledChromeNativeHostPath(input: {
  readonly arch?: string;
  readonly developmentRoot: string;
  readonly packaged: boolean;
  readonly resourcesPath?: string;
}): string | null {
  const arch = input.arch ?? process.arch;
  if (arch !== "arm64" && arch !== "x64") return null;
  if (input.packaged) {
    if (!input.resourcesPath) return null;
    return path.join(input.resourcesPath, "chrome-native-host", chromeNativeHostBinaryName);
  }
  return path.join(
    input.developmentRoot,
    "apps",
    "desktop",
    "generated-native",
    `darwin-${arch === "x64" ? "amd64" : arch}`,
    chromeNativeHostBinaryName,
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

export async function verifyChromeNativeHostExecutable(helperPath: string): Promise<string> {
  if (!path.isAbsolute(helperPath)) {
    throw new Error("Chrome native messaging host path must be absolute.");
  }
  const metadata = await lstat(helperPath);
  if (!metadata.isFile() || metadata.isSymbolicLink() || (metadata.mode & 0o111) === 0) {
    throw new Error("Chrome native messaging host must be a regular executable file.");
  }
  return await realpath(helperPath);
}

export async function registerChromeNativeMessagingManifests(options: {
  readonly appRoots?: readonly string[];
  readonly helperPath: string;
  readonly homeDirectory?: string;
  readonly platform?: NodeJS.Platform;
}): Promise<readonly string[]> {
  if ((options.platform ?? process.platform) !== "darwin") return [];
  const resolvedHelper = await verifyChromeNativeHostExecutable(options.helperPath);
  const content = chromeNativeHostManifestJson(resolvedHelper);
  const directories = macOsNativeMessagingDirectories({
    ...(options.appRoots ? { appRoots: options.appRoots } : {}),
    ...(options.homeDirectory ? { homeDirectory: options.homeDirectory } : {}),
  });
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
  return registered;
}

export async function removeChromeNativeMessagingManifests(options?: {
  readonly homeDirectory?: string;
  readonly platform?: NodeJS.Platform;
}): Promise<readonly string[]> {
  if ((options?.platform ?? process.platform) !== "darwin") return [];
  const directories = macOsNativeMessagingDirectories({
    ...(options?.homeDirectory ? { homeDirectory: options.homeDirectory } : {}),
    includeAll: true,
  });
  const removed: string[] = [];
  for (const directory of directories) {
    const manifestPath = path.join(directory, chromeNativeHostManifestFilename);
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
