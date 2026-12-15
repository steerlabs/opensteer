import { execFile, spawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
  DesktopExternalBrowserId,
  DesktopInstalledBrowser,
} from "@opensteer/protocol/desktop";

const execFileAsync = promisify(execFile);
const openTimeoutMs = 10_000;

interface BrowserSpec {
  readonly id: DesktopExternalBrowserId;
  readonly name: string;
  readonly bundleId: string;
  readonly macAppNames: readonly string[];
}

const chromiumBrowsers: readonly BrowserSpec[] = [
  { id: "helium", name: "Helium", bundleId: "net.imput.helium", macAppNames: ["Helium.app"] },
  {
    id: "chrome",
    name: "Chrome",
    bundleId: "com.google.Chrome",
    macAppNames: ["Google Chrome.app"],
  },
  { id: "arc", name: "Arc", bundleId: "company.thebrowser.Browser", macAppNames: ["Arc.app"] },
  {
    id: "brave",
    name: "Brave",
    bundleId: "com.brave.Browser",
    macAppNames: ["Brave Browser.app"],
  },
  {
    id: "edge",
    name: "Edge",
    bundleId: "com.microsoft.edgemac",
    macAppNames: ["Microsoft Edge.app"],
  },
  { id: "vivaldi", name: "Vivaldi", bundleId: "com.vivaldi.Vivaldi", macAppNames: ["Vivaldi.app"] },
  {
    id: "chromium",
    name: "Chromium",
    bundleId: "org.chromium.Chromium",
    macAppNames: ["Chromium.app"],
  },
];

function macAppRoots(): readonly string[] {
  return ["/Applications", path.join(os.homedir(), "Applications")];
}

function matchesBundleIdentifier(plistPath: string, expectedBundleId: string): boolean {
  try {
    const raw = readFileSync(plistPath, "utf8");
    if (!raw.startsWith("<?xml")) return true;
    const match = /<key>\s*CFBundleIdentifier\s*<\/key>\s*<string>\s*([^<\s]+)\s*<\/string>/u.exec(
      raw,
    );
    return match?.[1] === expectedBundleId;
  } catch {
    return false;
  }
}

function findMacAppPath(spec: BrowserSpec): string | null {
  for (const root of macAppRoots()) {
    for (const appName of spec.macAppNames) {
      const candidate = path.join(root, appName);
      const plistPath = path.join(candidate, "Contents", "Info.plist");
      if (existsSync(plistPath) && matchesBundleIdentifier(plistPath, spec.bundleId)) {
        return candidate;
      }
    }
  }
  return null;
}

const linuxBinaries: Partial<Record<DesktopExternalBrowserId, readonly string[]>> = {
  chrome: ["google-chrome", "google-chrome-stable"],
  chromium: ["chromium", "chromium-browser"],
  brave: ["brave-browser", "brave-browser-stable"],
  edge: ["microsoft-edge", "microsoft-edge-stable"],
  vivaldi: ["vivaldi", "vivaldi-stable"],
};

const windowsBinaries: Partial<Record<DesktopExternalBrowserId, readonly string[]>> = {
  chrome: ["Google/Chrome/Application/chrome.exe"],
  chromium: ["Chromium/Application/chrome.exe", "Chromium/Application/chromium.exe"],
  brave: ["BraveSoftware/Brave-Browser/Application/brave.exe"],
  edge: ["Microsoft/Edge/Application/msedge.exe"],
};

export function chromiumExecutable(
  browser: DesktopExternalBrowserId,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const windows = platform === "win32";
  const paths = windows ? path.win32 : path.posix;
  const binaries = windows
    ? windowsBinaries[browser]
    : platform === "linux"
      ? linuxBinaries[browser]
      : undefined;
  if (!binaries) return null;
  const roots = windows
    ? [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA]
    : [
        "/usr/bin",
        "/usr/local/bin",
        "/snap/bin",
        "/opt/google/chrome",
        ...(process.env.PATH ?? "").split(":"),
      ];
  for (const root of new Set(roots)) {
    if (!root || !paths.isAbsolute(root)) continue;
    for (const binary of binaries) {
      const candidate = paths.join(root, binary);
      try {
        if (!statSync(candidate).isFile()) continue;
        accessSync(candidate, constants.X_OK);
        return candidate;
      } catch {
        // The browser may be installed in another location.
      }
    }
  }
  return null;
}

// A new browser may keep running for days. Wait for launch, not for exit.
export async function launchChromium(executable: string, args: readonly string[]): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

export function listInstalledChromiumBrowsers(
  platform: NodeJS.Platform = process.platform,
): readonly DesktopInstalledBrowser[] {
  const installed: DesktopInstalledBrowser[] = [];
  for (const spec of chromiumBrowsers) {
    const location =
      platform === "darwin" ? findMacAppPath(spec) : chromiumExecutable(spec.id, platform);
    if (location) installed.push({ id: spec.id, name: spec.name });
  }
  return installed;
}

/** Launch only the browser selected by the person. */
export async function openUrlInChromiumBrowser(
  url: string,
  browser: DesktopExternalBrowserId,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const spec = chromiumBrowsers.find((candidate) => candidate.id === browser);
  if (!spec) {
    throw new Error("Couldn’t open that browser. Copy the link below and open it in Chrome.");
  }
  try {
    if (platform === "darwin") {
      await execFileAsync("/usr/bin/open", ["-b", spec.bundleId, url], { timeout: openTimeoutMs });
      return;
    }
    const executable = chromiumExecutable(spec.id, platform);
    if (!executable) throw new Error("Browser is not installed.");
    await launchChromium(executable, [url]);
  } catch {
    throw new Error(`Couldn’t open ${spec.name}. Copy the link below or choose another browser.`);
  }
}
